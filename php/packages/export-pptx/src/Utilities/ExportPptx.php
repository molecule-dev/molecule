<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use RuntimeException;
use Throwable;
use TypeError;
use ZipArchive;

/**
 * Pure-PHP OOXML `.pptx` deck exporter, image-format safety guards, and HTTP handler.
 *
 * @phpstan-type ChartDataPoint array{label:string,value:int|float}
 * @phpstan-type ChartSeries array{name:string,data:list<ChartDataPoint>}
 * @phpstan-type SlideElement array<string,mixed>
 * @phpstan-type Slide array{layout?:string,background?:string,elements:list<SlideElement>,notes?:string}
 * @phpstan-type Deck array{title?:string,author?:string,subject?:string,company?:string,slides:list<Slide>}
 * @phpstan-type ExportPptxOptions array{
 *   filename?:string,
 *   resolveImage?:callable(string,array<string,mixed>):string
 * }
 * @phpstan-type ExportPptxResult array{buffer:string,filename:string,contentType:string}
 */
final class ExportPptx
{
    public const string PPTX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

    private const int EMU_PER_INCH = 914400;

    /** @var array<string,string> */
    private const array BLOCKED_LABELS = [
        'icns' => 'ICNS (macOS icon bundle)',
        'jxl' => 'JPEG XL',
        'heif' => 'HEIF/HEIC',
    ];

    /** @var list<string> */
    private const array HEIF_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'];

    public static function sniffBlockedFormat(string $bytes): ?string
    {
        $len = strlen($bytes);
        if ($len >= 4) {
            if (substr($bytes, 0, 4) === 'icns') {
                return 'icns';
            }
            if (ord($bytes[0]) === 0xFF && ord($bytes[1]) === 0x0A) {
                return 'jxl';
            }
        }
        if ($len >= 12) {
            $box = substr($bytes, 4, 4);
            $brand = substr($bytes, 8, 4);
            if ($box === 'ftyp') {
                if ($brand === 'jxl ') {
                    return 'jxl';
                }
                if (in_array($brand, self::HEIF_BRANDS, true)) {
                    return 'heif';
                }
            }
        }

        return null;
    }

    public static function blockedFormatFromLabel(?string $label): ?string
    {
        if ($label === null || $label === '') {
            return null;
        }
        $l = strtolower($label);
        if (preg_match('/(^|[.\/])icns\b/', $l) === 1 || str_contains($l, 'image/x-icns')) {
            return 'icns';
        }
        if (preg_match('/(^|[.\/])jxl\b/', $l) === 1 || str_contains($l, 'image/jxl')) {
            return 'jxl';
        }
        if (preg_match('/(^|[.\/])(heic|heif)\b/', $l) === 1 || str_contains($l, 'image/heic') || str_contains($l, 'image/heif')) {
            return 'heif';
        }

        return null;
    }

    /** @param array{bytes?:string,mimeType?:string,src?:string} $input */
    public static function assertSafeImageFormat(array $input): void
    {
        $found = (isset($input['bytes']) ? self::sniffBlockedFormat($input['bytes']) : null)
            ?? self::blockedFormatFromLabel($input['mimeType'] ?? null)
            ?? self::blockedFormatFromLabel($input['src'] ?? null);
        if ($found === null) {
            return;
        }
        $label = self::BLOCKED_LABELS[$found] ?? $found;
        throw new RuntimeException(
            "Unsupported image format: {$label}. Deck export refuses it because the "
            .'image measurement library has an unpatched denial-of-service flaw in that parser '
            .'(GHSA-w3rx-r6r6-pgpr, GHSA-5p2g-fcmc-qvqq). Convert the image to PNG or JPEG.'
        );
    }

    public static function sniffImageMime(string $bytes): ?string
    {
        $len = strlen($bytes);
        if ($len >= 4 && ord($bytes[0]) === 0x89 && substr($bytes, 1, 3) === 'PNG') {
            return 'image/png';
        }
        if ($len >= 3 && ord($bytes[0]) === 0xFF && ord($bytes[1]) === 0xD8 && ord($bytes[2]) === 0xFF) {
            return 'image/jpeg';
        }
        if ($len >= 6 && (substr($bytes, 0, 6) === 'GIF87a' || substr($bytes, 0, 6) === 'GIF89a')) {
            return 'image/gif';
        }
        if ($len >= 12 && substr($bytes, 0, 4) === 'RIFF' && substr($bytes, 8, 4) === 'WEBP') {
            return 'image/webp';
        }
        if ($len >= 2 && substr($bytes, 0, 2) === 'BM') {
            return 'image/bmp';
        }
        $head = ltrim(substr($bytes, 0, min($len, 256)));
        if (str_starts_with($head, '<') && preg_match('/<svg[\s>]/', $head) === 1) {
            return 'image/svg+xml';
        }

        return null;
    }

    public static function sanitizeFilename(string $name): string
    {
        $cleaned = (string) preg_replace('/[\x00-\x1f\x7f<>:"\/\\\\|?*]+/', ' ', $name);
        $cleaned = trim((string) preg_replace('/\s+/', ' ', $cleaned));
        if ($cleaned === '') {
            $cleaned = 'deck';
        }
        if (preg_match('/\.pptx$/i', $cleaned) !== 1) {
            $cleaned .= '.pptx';
        }

        return $cleaned;
    }

    /**
     * @param  array<string,mixed>  $deck
     * @param  ExportPptxOptions  $options
     * @return ExportPptxResult
     */
    public static function exportPptx(array $deck, array $options = []): array
    {
        if (! isset($deck['slides']) || ! is_array($deck['slides']) || ! array_is_list($deck['slides'])) {
            throw new TypeError('exportPptx: deck.slides must be an array');
        }

        $resolveImage = $options['resolveImage'] ?? null;
        $layoutHint = 'widescreen';
        foreach ($deck['slides'] as $slide) {
            if (is_array($slide) && isset($slide['layout']) && is_string($slide['layout']) && $slide['layout'] !== '') {
                $layoutHint = $slide['layout'];
                break;
            }
        }
        $slideCx = $layoutHint === 'standard' ? 9144000 : 12192000;
        $slideCy = 6858000;

        /** @var array<string,string> $files */
        $files = [];
        /** @var array<string,string> $mediaExtensions */
        $mediaExtensions = [];
        /** @var list<string> $slideParts */
        $slideParts = [];
        /** @var list<string> $notesParts */
        $notesParts = [];
        /** @var list<string> $chartParts */
        $chartParts = [];
        $imageCounter = 0;
        $chartCounter = 0;

        foreach ($deck['slides'] as $idx => $slide) {
            if (! is_array($slide)) {
                throw new TypeError('exportPptx: slide must be an object');
            }
            $slideNum = $idx + 1;
            $slideParts[] = "/ppt/slides/slide{$slideNum}.xml";

            $rels = [
                ['id' => 'rId1', 'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout', 'target' => '../slideLayouts/slideLayout1.xml'],
            ];
            $nextRel = 2;

            $spXml = '';
            $shapeId = 2;
            $elements = is_array($slide['elements'] ?? null) ? $slide['elements'] : [];
            foreach ($elements as $el) {
                if (! is_array($el)) {
                    continue;
                }
                $kind = is_string($el['kind'] ?? null) ? $el['kind'] : '';
                if ($kind === 'text') {
                    $spXml .= self::buildTextXml($shapeId++, $el);
                } elseif ($kind === 'shape') {
                    $spXml .= self::buildShapeXml($shapeId++, $el);
                } elseif ($kind === 'image') {
                    [$imgBytes, $imgMime] = self::resolveImageElement($el, $resolveImage);
                    $ext = self::mimeToExtension($imgMime);
                    $mediaExtensions[$ext] = $imgMime;
                    $imageCounter++;
                    $mediaName = "image{$imageCounter}.{$ext}";
                    $files["ppt/media/{$mediaName}"] = $imgBytes;
                    $relId = 'rId'.$nextRel++;
                    $rels[] = [
                        'id' => $relId,
                        'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
                        'target' => "../media/{$mediaName}",
                    ];
                    $spXml .= self::buildImageXml($shapeId++, $el, $relId);
                } elseif ($kind === 'chart') {
                    $chartCounter++;
                    $chartName = "chart{$chartCounter}.xml";
                    $chartParts[] = "/ppt/charts/{$chartName}";
                    $files["ppt/charts/{$chartName}"] = self::buildChartXml($el);
                    $relId = 'rId'.$nextRel++;
                    $rels[] = [
                        'id' => $relId,
                        'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart',
                        'target' => "../charts/{$chartName}",
                    ];
                    $spXml .= self::buildChartFrameXml($shapeId++, $el, $relId);
                } else {
                    throw new RuntimeException('Unknown element kind: '.json_encode($el));
                }
            }

            if (isset($slide['notes']) && is_string($slide['notes']) && $slide['notes'] !== '') {
                $notesParts[] = "/ppt/notesSlides/notesSlide{$slideNum}.xml";
                $relId = 'rId'.$nextRel++;
                $rels[] = [
                    'id' => $relId,
                    'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide',
                    'target' => "../notesSlides/notesSlide{$slideNum}.xml",
                ];
                $files["ppt/notesSlides/notesSlide{$slideNum}.xml"] = self::buildNotesXml($slide['notes']);
                $files["ppt/notesSlides/_rels/notesSlide{$slideNum}.xml.rels"] = self::buildRelsXml([
                    ['id' => 'rId1', 'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide', 'target' => "../slides/slide{$slideNum}.xml"],
                ]);
            }

            $bgXml = '';
            if (isset($slide['background']) && is_string($slide['background']) && $slide['background'] !== '') {
                $hex = self::xmlEsc(self::stripHash($slide['background']));
                $bgXml = "<p:bg><p:bgPr><a:solidFill><a:srgbClr val=\"{$hex}\"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>";
            }

            $files["ppt/slides/slide{$slideNum}.xml"] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                .'<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                .'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
                .'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
                ."<p:cSld>{$bgXml}<p:spTree>"
                .'<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
                .'<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
                .$spXml
                .'</p:spTree></p:cSld></p:sld>';
            $files["ppt/slides/_rels/slide{$slideNum}.xml.rels"] = self::buildRelsXml($rels);
        }

        $files['[Content_Types].xml'] = self::buildContentTypesXml($slideParts, $notesParts, $chartParts, $mediaExtensions);
        $files['_rels/.rels'] = self::buildRelsXml([
            ['id' => 'rId1', 'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument', 'target' => 'ppt/presentation.xml'],
            ['id' => 'rId2', 'type' => 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'target' => 'docProps/core.xml'],
            ['id' => 'rId3', 'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties', 'target' => 'docProps/app.xml'],
        ]);
        $files['docProps/core.xml'] = self::buildCorePropsXml($deck);
        $files['docProps/app.xml'] = self::buildAppPropsXml($deck, count($slideParts));
        $files['ppt/presentation.xml'] = self::buildPresentationXml(count($slideParts), $slideCx, $slideCy);
        $presRels = [
            ['id' => 'rId1', 'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster', 'target' => 'slideMasters/slideMaster1.xml'],
            ['id' => 'rId2', 'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme', 'target' => 'theme/theme1.xml'],
        ];
        for ($i = 1; $i <= count($slideParts); $i++) {
            $presRels[] = [
                'id' => 'rId'.($i + 2),
                'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
                'target' => "slides/slide{$i}.xml",
            ];
        }
        $files['ppt/_rels/presentation.xml.rels'] = self::buildRelsXml($presRels);
        $files['ppt/slideMasters/slideMaster1.xml'] = self::buildSlideMasterXml();
        $files['ppt/slideMasters/_rels/slideMaster1.xml.rels'] = self::buildRelsXml([
            ['id' => 'rId1', 'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout', 'target' => '../slideLayouts/slideLayout1.xml'],
            ['id' => 'rId2', 'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme', 'target' => '../theme/theme1.xml'],
        ]);
        $files['ppt/slideLayouts/slideLayout1.xml'] = self::buildSlideLayoutXml();
        $files['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = self::buildRelsXml([
            ['id' => 'rId1', 'type' => 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster', 'target' => '../slideMasters/slideMaster1.xml'],
        ]);
        $files['ppt/theme/theme1.xml'] = self::buildThemeXml();

        $buffer = self::packZip($files);
        $title = is_string($deck['title'] ?? null) ? $deck['title'] : null;
        $filename = self::sanitizeFilename($options['filename'] ?? $title ?? 'deck');

        return [
            'buffer' => $buffer,
            'filename' => $filename,
            'contentType' => self::PPTX_CONTENT_TYPE,
        ];
    }

    /**
     * @param  array{
     *   validate?:callable(array<string,mixed>,ExportPptxOptions):void,
     *   resolveImage?:callable(string,array<string,mixed>):string
     * }  $handlerOptions
     * @return Closure(array{body:mixed},array{setHeader:callable(string,string):void,setStatus:callable(int):void,sendBuffer:callable(string):void,sendJson:callable(mixed):void}):void
     */
    public static function createPptxExportHandler(array $handlerOptions = []): Closure
    {
        $validate = $handlerOptions['validate'] ?? null;
        $resolveImage = $handlerOptions['resolveImage'] ?? null;

        return static function (array $req, array $res) use ($validate, $resolveImage): void {
            $parsed = self::parseRequestBody($req['body'] ?? null);
            if (isset($parsed['error'])) {
                $res['setStatus'](400);
                $res['sendJson'](['error' => $parsed['error']]);

                return;
            }
            $deck = $parsed['deck'];
            $options = $parsed['options'];

            if ($resolveImage === null) {
                $src = self::unresolvableImageSrc($deck);
                if ($src !== null) {
                    $res['setStatus'](400);
                    $res['sendJson']([
                        'error' => 'Image elements must carry their bytes (`data`). This handler does not read a `src` path or URL.',
                    ]);

                    return;
                }
            }

            if ($validate !== null) {
                try {
                    $validate($deck, $options);
                } catch (Throwable $err) {
                    $res['setStatus'](400);
                    $res['sendJson'](['error' => $err->getMessage()]);

                    return;
                }
            }

            if ($resolveImage !== null) {
                $options['resolveImage'] = $resolveImage;
            }
            $result = self::exportPptx($deck, $options);

            $res['setHeader']('Content-Type', $result['contentType']);
            $res['setHeader']('Content-Disposition', 'attachment; filename="'.self::encodeFilename($result['filename']).'"');
            $res['setHeader']('Content-Length', (string) strlen($result['buffer']));
            $res['setStatus'](200);
            $res['sendBuffer']($result['buffer']);
        };
    }

    /**
     * @param  array<string,mixed>  $el
     * @param  (callable(string,array<string,mixed>):string)|null  $resolveImage
     * @return array{0:string,1:string}
     */
    private static function resolveImageElement(array $el, ?callable $resolveImage): array
    {
        $sources = 0;
        foreach (['src', 'data', 'buffer'] as $k) {
            if (array_key_exists($k, $el) && $el[$k] !== null) {
                $sources++;
            }
        }
        if ($sources === 0) {
            throw new RuntimeException('image element requires one of: src, data, buffer');
        }
        if ($sources > 1) {
            throw new RuntimeException('image element accepts only one of: src, data, buffer');
        }

        if (isset($el['src']) && is_string($el['src'])) {
            if ($resolveImage === null) {
                throw new RuntimeException(
                    'image element has only `src`, which names a file or a URL. Send the image as `data` '
                    .'or `buffer`, or pass options.resolveImage to say how a src becomes image bytes: the '
                    .'export does not read files or fetch URLs on its own.'
                );
            }
            $resolved = $resolveImage($el['src'], $el);
            // Distinguish data URI string vs raw binary bytes
            if (preg_match('/^(?:data:)?image\/[\w.+-]+;base64,/i', $resolved) === 1 || str_starts_with($resolved, 'data:')) {
                $normalized = str_starts_with($resolved, 'data:') ? $resolved : 'data:'.$resolved;
                if (preg_match('/^data:image\/[\w.+-]+;base64,/i', $normalized) !== 1) {
                    throw new TypeError('resolveImage must return image bytes or an image data URI');
                }

                return self::decodeAndCheckDataUri($normalized);
            }
            $head = substr($resolved, 0, 64);
            $elMime = is_string($el['mimeType'] ?? null) ? $el['mimeType'] : null;
            $check = ['bytes' => $head];
            if ($elMime !== null) {
                $check['mimeType'] = $elMime;
            }
            self::assertSafeImageFormat($check);
            $mime = self::sniffImageMime(substr($resolved, 0, 256)) ?? $elMime;
            if ($mime === null) {
                throw new RuntimeException(
                    'could not tell the image format of the resolved `src`: its bytes are not PNG, JPEG, GIF, '
                    .'WebP, BMP or SVG. Return image bytes, or set the element’s mimeType.'
                );
            }

            return [$resolved, $mime];
        }

        if (isset($el['data']) && is_string($el['data'])) {
            $normalized = str_starts_with($el['data'], 'data:') ? $el['data'] : 'data:'.$el['data'];

            return self::decodeAndCheckDataUri($normalized);
        }

        $buf = is_string($el['buffer'] ?? null) ? $el['buffer'] : '';
        $mime = is_string($el['mimeType'] ?? null) ? $el['mimeType'] : 'image/png';
        self::assertSafeImageFormat(['bytes' => substr($buf, 0, 64), 'mimeType' => $mime]);

        return [$buf, $mime];
    }

    /** @return array{0:string,1:string} */
    private static function decodeAndCheckDataUri(string $dataUri): array
    {
        $comma = strpos($dataUri, ',');
        $b64 = $comma === false ? '' : substr($dataUri, $comma + 1);
        $mime = preg_match('/^data:([^;,]+)/', $dataUri, $m) === 1 ? $m[1] : 'image/png';
        $decodedHead = base64_decode(substr($b64, 0, 128), true);
        self::assertSafeImageFormat([
            'bytes' => is_string($decodedHead) ? $decodedHead : '',
            'mimeType' => $mime,
        ]);
        $bytes = base64_decode($b64, true);

        return [is_string($bytes) ? $bytes : '', $mime];
    }

    private static function mimeToExtension(string $mime): string
    {
        return match (strtolower($mime)) {
            'image/jpeg', 'image/jpg' => 'jpg',
            'image/gif' => 'gif',
            'image/webp' => 'webp',
            'image/bmp' => 'bmp',
            'image/svg+xml' => 'svg',
            default => 'png',
        };
    }

    private static function emu(mixed $inches): int
    {
        return (int) round((is_int($inches) || is_float($inches) ? (float) $inches : 0.0) * self::EMU_PER_INCH);
    }

    /** @param array<string,mixed> $el */
    private static function buildTextXml(int $id, array $el): string
    {
        $x = self::emu($el['x'] ?? 0);
        $y = self::emu($el['y'] ?? 0);
        $w = self::emu($el['w'] ?? 1);
        $h = self::emu($el['h'] ?? 1);
        $body = is_string($el['body'] ?? null) ? $el['body'] : '';
        $fontSize = (int) round((is_int($el['fontSize'] ?? null) || is_float($el['fontSize'] ?? null) ? (float) $el['fontSize'] : 18.0) * 100);
        $color = is_string($el['color'] ?? null) ? self::xmlEsc(self::stripHash($el['color'])) : '000000';
        $fontFace = is_string($el['fontFace'] ?? null) ? self::xmlEsc($el['fontFace']) : '';
        $boldAttr = ! empty($el['bold']) ? ' b="1"' : '';
        $italicAttr = ! empty($el['italic']) ? ' i="1"' : '';
        $uAttr = array_key_exists('underline', $el) ? ($el['underline'] ? ' u="sng"' : ' u="none"') : '';
        $align = match ($el['align'] ?? 'left') {
            'center' => 'ctr',
            'right' => 'r',
            'justify' => 'just',
            default => 'l',
        };
        $anchor = match ($el['valign'] ?? 'top') {
            'middle' => 'ctr',
            'bottom' => 'b',
            default => 't',
        };
        $latin = $fontFace !== '' ? "<a:latin typeface=\"{$fontFace}\"/>" : '';
        $rPr = "<a:rPr lang=\"en-US\" sz=\"{$fontSize}\"{$boldAttr}{$italicAttr}{$uAttr}><a:solidFill><a:srgbClr val=\"{$color}\"/></a:solidFill>{$latin}</a:rPr>";

        $paras = '';
        foreach (explode("\n", $body) as $line) {
            $paras .= "<a:p><a:pPr algn=\"{$align}\"/><a:r>{$rPr}<a:t>".self::xmlEsc($line).'</a:t></a:r></a:p>';
        }

        return '<p:sp>'
            ."<p:nvSpPr><p:cNvPr id=\"{$id}\" name=\"Text {$id}\"/><p:cNvSpPr txBox=\"1\"/><p:nvPr/></p:nvSpPr>"
            ."<p:spPr><a:xfrm><a:off x=\"{$x}\" y=\"{$y}\"/><a:ext cx=\"{$w}\" cy=\"{$h}\"/></a:xfrm><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>"
            ."<p:txBody><a:bodyPr wrap=\"square\" anchor=\"{$anchor}\"/><a:lstStyle/>{$paras}</p:txBody>"
            .'</p:sp>';
    }

    /** @param array<string,mixed> $el */
    private static function buildShapeXml(int $id, array $el): string
    {
        $x = self::emu($el['x'] ?? 0);
        $y = self::emu($el['y'] ?? 0);
        $w = self::emu($el['w'] ?? 1);
        $h = self::emu($el['h'] ?? 1);
        $prst = match ($el['shape'] ?? 'rect') {
            'roundedRect' => 'roundRect',
            'ellipse' => 'ellipse',
            'line' => 'line',
            default => 'rect',
        };
        $fillXml = is_string($el['fill'] ?? null) && $el['fill'] !== ''
            ? '<a:solidFill><a:srgbClr val="'.self::xmlEsc(self::stripHash($el['fill'])).'"/></a:solidFill>'
            : '<a:noFill/>';
        $lnXml = '';
        if (is_string($el['line'] ?? null) && $el['line'] !== '') {
            $lw = (int) round((is_int($el['lineWidth'] ?? null) || is_float($el['lineWidth'] ?? null) ? (float) $el['lineWidth'] : 1.0) * 12700);
            $lnXml = "<a:ln w=\"{$lw}\"><a:solidFill><a:srgbClr val=\"".self::xmlEsc(self::stripHash($el['line'])).'"/></a:solidFill></a:ln>';
        } elseif (isset($el['lineWidth']) && (is_int($el['lineWidth']) || is_float($el['lineWidth']))) {
            $lw = (int) round((float) $el['lineWidth'] * 12700);
            $lnXml = "<a:ln w=\"{$lw}\"><a:solidFill><a:srgbClr val=\"000000\"/></a:solidFill></a:ln>";
        }

        return '<p:sp>'
            ."<p:nvSpPr><p:cNvPr id=\"{$id}\" name=\"Shape {$id}\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>"
            ."<p:spPr><a:xfrm><a:off x=\"{$x}\" y=\"{$y}\"/><a:ext cx=\"{$w}\" cy=\"{$h}\"/></a:xfrm><a:prstGeom prst=\"{$prst}\"><a:avLst/></a:prstGeom>{$fillXml}{$lnXml}</p:spPr>"
            .'</p:sp>';
    }

    /** @param array<string,mixed> $el */
    private static function buildImageXml(int $id, array $el, string $relId): string
    {
        $x = self::emu($el['x'] ?? 0);
        $y = self::emu($el['y'] ?? 0);
        $w = self::emu($el['w'] ?? 1);
        $h = self::emu($el['h'] ?? 1);
        $alt = is_string($el['altText'] ?? null) ? ' descr="'.self::xmlEsc($el['altText']).'"' : '';

        return '<p:pic>'
            ."<p:nvPicPr><p:cNvPr id=\"{$id}\" name=\"Image {$id}\"{$alt}/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>"
            ."<p:blipFill><a:blip r:embed=\"{$relId}\"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>"
            ."<p:spPr><a:xfrm><a:off x=\"{$x}\" y=\"{$y}\"/><a:ext cx=\"{$w}\" cy=\"{$h}\"/></a:xfrm><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom></p:spPr>"
            .'</p:pic>';
    }

    /** @param array<string,mixed> $el */
    private static function buildChartFrameXml(int $id, array $el, string $relId): string
    {
        $x = self::emu($el['x'] ?? 0);
        $y = self::emu($el['y'] ?? 0);
        $w = self::emu($el['w'] ?? 4);
        $h = self::emu($el['h'] ?? 3);

        return '<p:graphicFrame>'
            ."<p:nvGraphicFramePr><p:cNvPr id=\"{$id}\" name=\"Chart {$id}\"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>"
            ."<p:xfrm><a:off x=\"{$x}\" y=\"{$y}\"/><a:ext cx=\"{$w}\" cy=\"{$h}\"/></p:xfrm>"
            .'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">'
            ."<c:chart xmlns:c=\"http://schemas.openxmlformats.org/drawingml/2006/chart\" r:id=\"{$relId}\"/>"
            .'</a:graphicData></a:graphic></p:graphicFrame>';
    }

    /** @param array<string,mixed> $el */
    private static function buildChartXml(array $el): string
    {
        $chartType = is_string($el['chart'] ?? null) ? $el['chart'] : 'bar';
        $seriesList = is_array($el['series'] ?? null) ? $el['series'] : [];
        if ($chartType === 'pie' && count($seriesList) > 1) {
            $seriesList = [$seriesList[0]];
        }
        $serXml = '';
        foreach (array_values($seriesList) as $idx => $ser) {
            if (! is_array($ser)) {
                continue;
            }
            $name = is_string($ser['name'] ?? null) ? self::xmlEsc($ser['name']) : "Series {$idx}";
            $pts = is_array($ser['data'] ?? null) ? $ser['data'] : [];
            $catPts = '';
            $valPts = '';
            foreach (array_values($pts) as $pIdx => $pt) {
                if (! is_array($pt)) {
                    continue;
                }
                $lbl = is_string($pt['label'] ?? null) ? self::xmlEsc($pt['label']) : '';
                $val = is_int($pt['value'] ?? null) || is_float($pt['value'] ?? null) ? (string) $pt['value'] : '0';
                $catPts .= "<c:pt idx=\"{$pIdx}\"><c:v>{$lbl}</c:v></c:pt>";
                $valPts .= "<c:pt idx=\"{$pIdx}\"><c:v>{$val}</c:v></c:pt>";
            }
            $cnt = count($pts);
            $serXml .= "<c:ser><c:idx val=\"{$idx}\"/><c:order val=\"{$idx}\"/>"
                ."<c:tx><c:v>{$name}</c:v></c:tx>"
                ."<c:cat><c:strLit><c:ptCount val=\"{$cnt}\"/>{$catPts}</c:strLit></c:cat>"
                ."<c:val><c:numLit><c:ptCount val=\"{$cnt}\"/>{$valPts}</c:numLit></c:val></c:ser>";
        }

        $plotInner = match ($chartType) {
            'line' => "<c:lineChart>{$serXml}<c:axId val=\"1\"/><c:axId val=\"2\"/></c:lineChart><c:catAx><c:axId val=\"1\"/><c:scaling><c:orientation val=\"minMax\"/></c:scaling><c:axPos val=\"b\"/><c:crossAx val=\"2\"/></c:catAx><c:valAx><c:axId val=\"2\"/><c:scaling><c:orientation val=\"minMax\"/></c:scaling><c:axPos val=\"l\"/><c:crossAx val=\"1\"/></c:valAx>",
            'pie' => "<c:pieChart>{$serXml}</c:pieChart>",
            default => "<c:barChart><c:barDir val=\"col\"/>{$serXml}<c:axId val=\"1\"/><c:axId val=\"2\"/></c:barChart><c:catAx><c:axId val=\"1\"/><c:scaling><c:orientation val=\"minMax\"/></c:scaling><c:axPos val=\"b\"/><c:crossAx val=\"2\"/></c:catAx><c:valAx><c:axId val=\"2\"/><c:scaling><c:orientation val=\"minMax\"/></c:scaling><c:axPos val=\"l\"/><c:crossAx val=\"1\"/></c:valAx>",
        };
        $titleXml = is_string($el['title'] ?? null) && $el['title'] !== ''
            ? '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>'.self::xmlEsc($el['title']).'</a:t></a:r></a:p></c:rich></c:tx></c:title>'
            : '';
        $showLegend = array_key_exists('showLegend', $el) ? (bool) $el['showLegend'] : count($seriesList) > 1;
        $legendXml = $showLegend ? '<c:legend><c:legendPos val="r"/></c:legend>' : '';

        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            .'<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            ."<c:chart>{$titleXml}<c:plotArea>{$plotInner}</c:plotArea>{$legendXml}</c:chart></c:chartSpace>";
    }

    private static function buildNotesXml(string $notes): string
    {
        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            .'<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            .'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
            .'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
            .'<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
            .'<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>'
            .'<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>'.self::xmlEsc($notes).'</a:t></a:r></a:p></p:txBody></p:sp>'
            .'</p:spTree></p:cSld></p:notes>';
    }

    /**
     * @param  list<string>  $slides
     * @param  list<string>  $notes
     * @param  list<string>  $charts
     * @param  array<string,string>  $mediaExtensions
     */
    private static function buildContentTypesXml(array $slides, array $notes, array $charts, array $mediaExtensions): string
    {
        $out = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            .'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            .'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            .'<Default Extension="xml" ContentType="application/xml"/>';
        foreach ($mediaExtensions as $ext => $mime) {
            $out .= '<Default Extension="'.self::xmlEsc($ext).'" ContentType="'.self::xmlEsc($mime).'"/>';
        }
        $out .= '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
            .'<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>'
            .'<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>'
            .'<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
            .'<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
            .'<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>';
        foreach ($slides as $part) {
            $out .= '<Override PartName="'.$part.'" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>';
        }
        foreach ($notes as $part) {
            $out .= '<Override PartName="'.$part.'" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>';
        }
        foreach ($charts as $part) {
            $out .= '<Override PartName="'.$part.'" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>';
        }

        return $out.'</Types>';
    }

    /** @param list<array{id:string,type:string,target:string}> $rels */
    private static function buildRelsXml(array $rels): string
    {
        $out = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            .'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
        foreach ($rels as $r) {
            $out .= '<Relationship Id="'.self::xmlEsc($r['id']).'" Type="'.self::xmlEsc($r['type']).'" Target="'.self::xmlEsc($r['target']).'"/>';
        }

        return $out.'</Relationships>';
    }

    /** @param array<string,mixed> $deck */
    private static function buildCorePropsXml(array $deck): string
    {
        $title = is_string($deck['title'] ?? null) ? '<dc:title>'.self::xmlEsc($deck['title']).'</dc:title>' : '';
        $author = is_string($deck['author'] ?? null) ? '<dc:creator>'.self::xmlEsc($deck['author']).'</dc:creator>' : '';
        $subject = is_string($deck['subject'] ?? null) ? '<dc:subject>'.self::xmlEsc($deck['subject']).'</dc:subject>' : '';

        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            .'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">'
            .$title.$author.$subject
            .'</cp:coreProperties>';
    }

    /** @param array<string,mixed> $deck */
    private static function buildAppPropsXml(array $deck, int $slideCount): string
    {
        $company = is_string($deck['company'] ?? null) ? '<Company>'.self::xmlEsc($deck['company']).'</Company>' : '';

        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            .'<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
            ."<Slides>{$slideCount}</Slides>{$company}</Properties>";
    }

    private static function buildPresentationXml(int $slideCount, int $cx, int $cy): string
    {
        $sldIds = '';
        for ($i = 1; $i <= $slideCount; $i++) {
            $sid = 255 + $i;
            $rid = 'rId'.($i + 2);
            $sldIds .= "<p:sldId id=\"{$sid}\" r:id=\"{$rid}\"/>";
        }

        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            .'<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            .'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
            .'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
            .'<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>'
            ."<p:sldIdLst>{$sldIds}</p:sldIdLst>"
            ."<p:sldSz cx=\"{$cx}\" cy=\"{$cy}\"/>"
            .'<p:notesSz cx="6858000" cy="9144000"/>'
            .'</p:presentation>';
    }

    private static function buildSlideMasterXml(): string
    {
        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            .'<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            .'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
            .'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
            .'<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>'
            .'<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
            .'<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>';
    }

    private static function buildSlideLayoutXml(): string
    {
        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            .'<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            .'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
            .'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">'
            .'<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>';
    }

    private static function buildThemeXml(): string
    {
        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            .'<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Molecule">'
            .'<a:themeElements><a:clrScheme name="Molecule">'
            .'<a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>'
            .'<a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>'
            .'<a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="16A34A"/></a:accent2>'
            .'<a:accent3><a:srgbClr val="D97706"/></a:accent3><a:accent4><a:srgbClr val="DC2626"/></a:accent4>'
            .'<a:accent5><a:srgbClr val="7C3AED"/></a:accent5><a:accent6><a:srgbClr val="0891B2"/></a:accent6>'
            .'<a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink>'
            .'</a:clrScheme><a:fontScheme name="Molecule"><a:majorFont><a:latin typeface="Calibri"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme>'
            .'<a:fmtScheme name="Molecule"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>'
            .'</a:themeElements></a:theme>';
    }

    /** @param array<string,string> $files */
    private static function packZip(array $files): string
    {
        $tmp = tempnam(sys_get_temp_dir(), 'mol-pptx-');
        if ($tmp === false) {
            throw new RuntimeException('Unable to allocate temporary file for PPTX export');
        }
        $zip = new ZipArchive;
        if ($zip->open($tmp, ZipArchive::CREATE | ZipArchive::OVERWRITE) !== true) {
            @unlink($tmp);
            throw new RuntimeException('Unable to open ZIP archive for PPTX export');
        }
        try {
            foreach ($files as $path => $content) {
                $zip->addFromString($path, $content);
            }
            $zip->close();
            $bytes = file_get_contents($tmp);
            if (! is_string($bytes)) {
                throw new RuntimeException('Unable to read generated PPTX archive');
            }

            return $bytes;
        } finally {
            @unlink($tmp);
        }
    }

    private static function stripHash(string $color): string
    {
        return str_starts_with($color, '#') ? substr($color, 1) : $color;
    }

    private static function xmlEsc(string $value): string
    {
        return strtr($value, [
            '&' => '&amp;',
            '<' => '&lt;',
            '>' => '&gt;',
            '"' => '&quot;',
            "'" => '&apos;',
        ]);
    }

    private static function encodeFilename(string $filename): string
    {
        return (string) preg_replace_callback('/[\x00-\x1f"\\\\]/', static function (array $m): string {
            $c = $m[0];
            if ($c === '"' || $c === '\\') {
                return '\\'.$c;
            }

            return '%'.strtoupper(str_pad(dechex(ord($c)), 2, '0', STR_PAD_LEFT));
        }, $filename);
    }

    /** @param array<string,mixed> $deck */
    private static function unresolvableImageSrc(array $deck): ?string
    {
        $slides = is_array($deck['slides'] ?? null) ? $deck['slides'] : [];
        foreach ($slides as $slide) {
            if (! is_array($slide) || ! is_array($slide['elements'] ?? null)) {
                continue;
            }
            foreach ($slide['elements'] as $el) {
                if (is_array($el) && ($el['kind'] ?? null) === 'image' && isset($el['src']) && is_string($el['src'])) {
                    return $el['src'];
                }
            }
        }

        return null;
    }

    /** @return array{error:string}|array{deck:array<string,mixed>,options:ExportPptxOptions} */
    private static function parseRequestBody(mixed $body): array
    {
        if (! self::isRecord($body)) {
            return ['error' => 'Request body must be a JSON object'];
        }
        $envelope = array_key_exists('deck', $body) && self::isRecord($body['deck']);
        $source = $envelope ? $body['deck'] : $body;
        if (! isset($source['slides']) || ! is_array($source['slides']) || ! array_is_list($source['slides'])) {
            return [
                'error' => $envelope
                    ? 'deck.slides must be an array'
                    : 'Request body must contain `slides` (or `deck.slides`)',
            ];
        }

        $slides = [];
        foreach ($source['slides'] as $raw) {
            if (! self::isRecord($raw)) {
                return ['error' => 'deck.slides contains a malformed slide'];
            }
            $elements = $raw['elements'] ?? [];
            $layout = $raw['layout'] ?? null;
            $background = $raw['background'] ?? null;
            $notes = $raw['notes'] ?? null;
            if (
                ! is_array($elements)
                || ! array_is_list($elements)
                || ($layout !== null && $layout !== 'standard' && $layout !== 'widescreen')
                || ($background !== null && ! is_string($background))
                || ($notes !== null && ! is_string($notes))
            ) {
                return ['error' => 'deck.slides contains a malformed slide or element'];
            }
            foreach ($elements as $el) {
                if (! self::isElement($el)) {
                    return ['error' => 'deck.slides contains a malformed slide or element'];
                }
            }
            $slides[] = array_merge($raw, ['elements' => $elements]);
        }

        foreach (['title', 'author', 'subject', 'company'] as $metaKey) {
            if (array_key_exists($metaKey, $source) && $source[$metaKey] !== null && ! is_string($source[$metaKey])) {
                return ['error' => 'deck metadata must be strings'];
            }
        }
        $filename = $envelope && self::isRecord($body['options'] ?? null) ? ($body['options']['filename'] ?? null) : null;
        if ($filename !== null && ! is_string($filename)) {
            return ['error' => 'options.filename must be a string'];
        }

        $deckOut = array_merge($source, ['slides' => $slides]);
        $optsOut = $filename === null ? [] : ['filename' => $filename];

        return ['deck' => $deckOut, 'options' => $optsOut];
    }

    /** @phpstan-assert-if-true array<string,mixed> $value */
    private static function isRecord(mixed $value): bool
    {
        return is_array($value) && ($value === [] || ! array_is_list($value));
    }

    /** @phpstan-assert-if-true int|float $value */
    private static function isNum(mixed $value): bool
    {
        return (is_int($value) || is_float($value)) && is_finite((float) $value);
    }

    private static function isOptNum(mixed $v): bool
    {
        return $v === null || self::isNum($v);
    }

    private static function isOptStr(mixed $v): bool
    {
        return $v === null || is_string($v);
    }

    private static function isOptBool(mixed $v): bool
    {
        return $v === null || is_bool($v);
    }

    private static function isElement(mixed $value): bool
    {
        if (
            ! self::isRecord($value)
            || ! self::isNum($value['x'] ?? null)
            || ! self::isNum($value['y'] ?? null)
            || ! self::isNum($value['w'] ?? null)
            || ! self::isNum($value['h'] ?? null)
        ) {
            return false;
        }

        return match ($value['kind'] ?? null) {
            'text' => is_string($value['body'] ?? null)
                && self::isOptStr($value['fontFace'] ?? null)
                && self::isOptStr($value['color'] ?? null)
                && self::isOptNum($value['fontSize'] ?? null)
                && self::isOptBool($value['bold'] ?? null)
                && self::isOptBool($value['italic'] ?? null)
                && self::isOptBool($value['underline'] ?? null)
                && in_array($value['align'] ?? null, [null, 'left', 'center', 'right', 'justify'], true)
                && in_array($value['valign'] ?? null, [null, 'top', 'middle', 'bottom'], true),
            'image' => self::isOptStr($value['src'] ?? null)
                && self::isOptStr($value['data'] ?? null)
                && self::isOptStr($value['mimeType'] ?? null)
                && self::isOptStr($value['altText'] ?? null)
                && self::isOptStr($value['buffer'] ?? null),
            'shape' => in_array($value['shape'] ?? null, ['rect', 'roundedRect', 'ellipse', 'line'], true)
                && self::isOptStr($value['fill'] ?? null)
                && self::isOptStr($value['line'] ?? null)
                && self::isOptNum($value['lineWidth'] ?? null)
                && self::isOptNum($value['rectRadius'] ?? null),
            'chart' => self::isChartElement($value),
            default => false,
        };
    }

    /** @param array<string,mixed> $value */
    private static function isChartElement(array $value): bool
    {
        if (
            ! in_array($value['chart'] ?? null, ['bar', 'line', 'pie'], true)
            || ! self::isOptStr($value['title'] ?? null)
            || ! self::isOptBool($value['showLegend'] ?? null)
            || ! isset($value['series'])
            || ! is_array($value['series'])
            || ! array_is_list($value['series'])
        ) {
            return false;
        }
        foreach ($value['series'] as $series) {
            if (
                ! self::isRecord($series)
                || ! is_string($series['name'] ?? null)
                || ! isset($series['data'])
                || ! is_array($series['data'])
                || ! array_is_list($series['data'])
            ) {
                return false;
            }
            foreach ($series['data'] as $pt) {
                if (! self::isRecord($pt) || ! is_string($pt['label'] ?? null) || ! self::isNum($pt['value'] ?? null)) {
                    return false;
                }
            }
        }

        return true;
    }
}
