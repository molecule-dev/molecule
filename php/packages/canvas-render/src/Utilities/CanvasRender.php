<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use RangeException;
use RuntimeException;
use Throwable;
use TypeError;

/**
 * Server-side 2D canvas document renderer (SVG, pure-PHP PNG, PDF) plus HTTP handler.
 *
 * @phpstan-type CanvasDocument array{
 *   width:int|float,
 *   height:int|float,
 *   background?:string,
 *   layers:list<array<string,mixed>>
 * }
 * @phpstan-type RenderOptions array{
 *   format:string,
 *   width?:int|float,
 *   height?:int|float,
 *   dpi?:int|float
 * }
 * @phpstan-type RenderResult array{
 *   buffer:string,
 *   contentType:string,
 *   extension:string
 * }
 * @phpstan-type CanvasModule array{
 *   createCanvas:callable(int,int):array{getContext:callable(string):object,toBuffer:callable(string):string},
 *   loadImage?:callable(string):mixed
 * }
 * @phpstan-type CanvasRenderRequest array{body:mixed}
 * @phpstan-type CanvasRenderResponse array{
 *   setHeader:callable(string,string):void,
 *   setStatus:callable(int):void,
 *   sendBuffer:callable(string):void,
 *   sendJson:callable(mixed):void
 * }
 */
final class CanvasRender
{
    public const string PNG_CONTENT_TYPE = 'image/png';

    public const string SVG_CONTENT_TYPE = 'image/svg+xml';

    public const string PDF_CONTENT_TYPE = 'application/pdf';

    /** @var CanvasModule|null */
    private static ?array $injectedModule = null;

    /** @param CanvasModule|null $mod */
    public static function setCanvasModule(?array $mod): void
    {
        self::$injectedModule = $mod;
    }

    /** @return CanvasModule */
    public static function loadCanvasModule(): array
    {
        if (self::$injectedModule !== null) {
            return self::$injectedModule;
        }

        return [
            'createCanvas' => static function (int $width, int $height): array {
                $ctx = new SoftwareCanvas2D($width, $height);

                return [
                    'getContext' => static fn (string $kind): object => $ctx,
                    'toBuffer' => static fn (string $mimeType): string => $ctx->toPngBuffer(),
                ];
            },
            'loadImage' => static function (string $source): string {
                if (! str_starts_with($source, 'data:') && ! str_starts_with($source, "\x89PNG\r\n\x1A\n")) {
                    throw new TypeError('Native PNG images require an inline data URI or a Buffer');
                }

                return $source;
            },
        ];
    }

    /**
     * @param  array<string,mixed>  $doc
     * @param  RenderOptions  $options
     * @return RenderResult
     */
    public static function renderCanvasDocument(array $doc, array $options): array
    {
        if (! isset($doc['layers']) || ! is_array($doc['layers']) || ! array_is_list($doc['layers'])) {
            throw new TypeError('renderCanvasDocument: doc.layers must be an array');
        }
        if (
            ! isset($doc['width'], $doc['height'])
            || ! (is_int($doc['width']) || is_float($doc['width']))
            || ! (is_int($doc['height']) || is_float($doc['height']))
        ) {
            throw new TypeError('renderCanvasDocument: doc.width and doc.height must be numbers');
        }

        /** @var CanvasDocument $doc */
        return match ($options['format']) {
            'png' => [
                'buffer' => self::renderPng($doc, $options),
                'contentType' => self::PNG_CONTENT_TYPE,
                'extension' => 'png',
            ],
            'svg' => [
                'buffer' => self::renderSvg($doc, $options),
                'contentType' => self::SVG_CONTENT_TYPE,
                'extension' => 'svg',
            ],
            'pdf' => [
                'buffer' => self::renderPdf($doc, $options),
                'contentType' => self::PDF_CONTENT_TYPE,
                'extension' => 'pdf',
            ],
            default => throw new RuntimeException("Unsupported format: {$options['format']}"),
        };
    }

    /**
     * @param  CanvasDocument  $doc
     * @param  RenderOptions  $options
     */
    public static function renderSvg(array $doc, array $options): string
    {
        $targetWidth = $options['width'] ?? $doc['width'];
        $targetHeight = $options['height'] ?? $doc['height'];

        $parts = [
            '<svg xmlns="http://www.w3.org/2000/svg" width="'.self::num($targetWidth).'" height="'.self::num($targetHeight)
                .'" viewBox="0 0 '.self::num($doc['width']).' '.self::num($doc['height']).'">',
        ];
        if (isset($doc['background']) && $doc['background'] !== '') {
            $parts[] = '<rect x="0" y="0" width="'.self::num($doc['width']).'" height="'.self::num($doc['height'])
                .'" fill="'.self::escapeAttr($doc['background']).'"/>';
        }
        foreach ($doc['layers'] as $layer) {
            $parts[] = self::layerToSvg($layer);
        }
        $parts[] = '</svg>';

        return implode('', $parts);
    }

    /**
     * @param  CanvasDocument  $doc
     * @param  RenderOptions  $options
     */
    public static function renderPng(array $doc, array $options): string
    {
        $dpi = (float) ($options['dpi'] ?? 1);
        $targetWidth = (float) ($options['width'] ?? $doc['width']);
        $targetHeight = (float) ($options['height'] ?? $doc['height']);

        $pixelWidth = max(1, (int) floor($targetWidth * $dpi + 0.5));
        $pixelHeight = max(1, (int) floor($targetHeight * $dpi + 0.5));
        if (max($pixelWidth, $pixelHeight) > 32_768 || $pixelWidth * $pixelHeight > 64_000_000) {
            throw new RangeException('Requested PNG dimensions exceed the canvas raster limit');
        }

        $mod = self::loadCanvasModule();
        $canvas = ($mod['createCanvas'])($pixelWidth, $pixelHeight);
        $ctx = ($canvas['getContext'])('2d');
        $loadImage = $mod['loadImage'] ?? null;

        self::callCtx($ctx, 'save');
        $fitX = ($targetWidth / (float) $doc['width']) * $dpi;
        $fitY = ($targetHeight / (float) $doc['height']) * $dpi;
        self::callCtx($ctx, 'scale', $fitX, $fitY);

        if (isset($doc['background']) && $doc['background'] !== '') {
            self::setCtxProp($ctx, 'fillStyle', $doc['background']);
            self::callCtx($ctx, 'fillRect', 0.0, 0.0, (float) $doc['width'], (float) $doc['height']);
        }

        foreach ($doc['layers'] as $layer) {
            self::drawLayer($ctx, $layer, $loadImage);
        }

        self::callCtx($ctx, 'restore');

        return ($canvas['toBuffer'])('image/png');
    }

    /**
     * @param  CanvasDocument  $doc
     * @param  RenderOptions  $options
     */
    public static function renderPdf(array $doc, array $options): string
    {
        $targetWidth = $options['width'] ?? $doc['width'];
        $targetHeight = $options['height'] ?? $doc['height'];
        $svgBuffer = self::renderSvg($doc, $options);

        $contentStreamLines = [];
        if (isset($doc['background']) && $doc['background'] !== '') {
            [$r, $g, $b] = self::parsePdfColor($doc['background']);
            $contentStreamLines[] = self::num($r).' '.self::num($g).' '.self::num($b).' rg';
            $contentStreamLines[] = '0 0 '.self::num($targetWidth).' '.self::num($targetHeight).' re f';
        }
        $layerCount = count($doc['layers']);
        $contentStreamLines[] = 'BT';
        $contentStreamLines[] = '/F1 12 Tf';
        $contentStreamLines[] = '1 0 0 1 12 '.self::num((float) $targetHeight - 24).' Tm';
        $contentStreamLines[] = '('.self::escapePdfString("canvas ({$layerCount} layers)").') Tj';
        $contentStreamLines[] = 'ET';
        $contentStream = implode("\n", $contentStreamLines);

        return self::buildPdf($targetWidth, $targetHeight, $contentStream, $svgBuffer);
    }

    /**
     * @param  array{
     *   validate?:callable(CanvasDocument,RenderOptions):void,
     *   filename?:string
     * }  $handlerOptions
     * @return Closure(CanvasRenderRequest, CanvasRenderResponse): void
     */
    public static function createCanvasRenderHandler(array $handlerOptions = []): Closure
    {
        $baseFilename = $handlerOptions['filename'] ?? 'canvas';
        if (preg_match('/^[a-zA-Z0-9_.-]+$/', $baseFilename) !== 1) {
            throw new TypeError('The canvas response filename contains invalid characters');
        }
        $validate = $handlerOptions['validate'] ?? null;

        return static function (array $req, array $res) use ($baseFilename, $validate): void {
            $parsed = self::parseRequestBody($req['body'] ?? null);
            if (isset($parsed['error'])) {
                $res['setStatus'](400);
                $res['sendJson'](['error' => $parsed['error']]);

                return;
            }
            $doc = $parsed['doc'];
            $options = $parsed['options'];

            if ($validate !== null) {
                try {
                    $validate($doc, $options);
                } catch (Throwable $err) {
                    $res['setStatus'](400);
                    $res['sendJson'](['error' => $err->getMessage()]);

                    return;
                }
            }

            $result = self::renderCanvasDocument($doc, $options);
            $res['setHeader']('Content-Type', $result['contentType']);
            $res['setHeader']('Content-Disposition', "attachment; filename=\"{$baseFilename}.{$result['extension']}\"");
            $res['setHeader']('Content-Length', (string) strlen($result['buffer']));
            $res['setStatus'](200);
            $res['sendBuffer']($result['buffer']);
        };
    }

    /** @param array<string,mixed> $layer */
    private static function layerToSvg(array $layer): string
    {
        $kind = is_string($layer['kind'] ?? null) ? $layer['kind'] : '';

        return match ($kind) {
            'rect' => self::rectSvg($layer),
            'ellipse' => self::ellipseSvg($layer),
            'line' => self::lineSvg($layer),
            'path' => self::pathSvg($layer),
            'text' => self::textSvg($layer),
            'image' => self::imageSvg($layer),
            'group' => self::groupSvg($layer),
            default => throw new RuntimeException('Unknown layer kind: '.json_encode($layer)),
        };
    }

    /** @param array<string,mixed> $layer */
    private static function rectSvg(array $layer): string
    {
        $radiusVal = self::asFloat($layer['radius'] ?? 0);
        $radius = $radiusVal > 0 ? ' rx="'.self::num($radiusVal).'" ry="'.self::num($radiusVal).'"' : '';

        return '<rect x="'.self::num(self::asNum($layer['x'] ?? 0))
            .'" y="'.self::num(self::asNum($layer['y'] ?? 0))
            .'" width="'.self::num(self::asNum($layer['width'] ?? 0))
            .'" height="'.self::num(self::asNum($layer['height'] ?? 0))
            .'"'.$radius.self::shapeAttrs($layer).self::transformAttr($layer).'/>';
    }

    /** @param array<string,mixed> $layer */
    private static function ellipseSvg(array $layer): string
    {
        $x = self::asFloat($layer['x'] ?? 0);
        $y = self::asFloat($layer['y'] ?? 0);
        $w = self::asFloat($layer['width'] ?? 0);
        $h = self::asFloat($layer['height'] ?? 0);
        $cx = $x + $w / 2.0;
        $cy = $y + $h / 2.0;

        return '<ellipse cx="'.self::num($cx).'" cy="'.self::num($cy)
            .'" rx="'.self::num($w / 2.0).'" ry="'.self::num($h / 2.0)
            .'"'.self::shapeAttrs($layer).self::transformAttr($layer).'/>';
    }

    /** @param array<string,mixed> $layer */
    private static function lineSvg(array $layer): string
    {
        $noFill = $layer;
        unset($noFill['fill']);

        return '<line x1="'.self::num(self::asNum($layer['x1'] ?? 0))
            .'" y1="'.self::num(self::asNum($layer['y1'] ?? 0))
            .'" x2="'.self::num(self::asNum($layer['x2'] ?? 0))
            .'" y2="'.self::num(self::asNum($layer['y2'] ?? 0))
            .'"'.self::shapeAttrs($noFill).self::transformAttr($layer).'/>';
    }

    /** @param array<string,mixed> $layer */
    private static function pathSvg(array $layer): string
    {
        $d = is_string($layer['d'] ?? null) ? $layer['d'] : '';

        return '<path d="'.self::escapeAttr($d).'"'.self::shapeAttrs($layer).self::transformAttr($layer).'/>';
    }

    /** @param array<string,mixed> $layer */
    private static function textSvg(array $layer): string
    {
        $family = is_string($layer['fontFamily'] ?? null) ? $layer['fontFamily'] : 'sans-serif';
        $size = self::asNum($layer['fontSize'] ?? 16);
        $weightRaw = $layer['fontWeight'] ?? 'normal';
        $weight = is_string($weightRaw) || is_int($weightRaw) || is_float($weightRaw) ? (string) $weightRaw : 'normal';
        $style = ! empty($layer['italic']) ? ' font-style="italic"' : '';
        $fillVal = is_string($layer['fill'] ?? null) ? $layer['fill'] : '#000000';
        $fill = ' fill="'.self::escapeAttr($fillVal).'"';
        $stroke = is_string($layer['stroke'] ?? null) && $layer['stroke'] !== ''
            ? ' stroke="'.self::escapeAttr($layer['stroke']).'" stroke-width="'.self::num(self::asNum($layer['strokeWidth'] ?? 1)).'"'
            : '';
        $align = match ($layer['align'] ?? null) {
            'center' => 'middle',
            'right' => 'end',
            default => 'start',
        };
        $baseline = match ($layer['baseline'] ?? null) {
            'top' => 'hanging',
            'middle' => 'middle',
            'bottom' => 'text-after-edge',
            default => 'alphabetic',
        };
        $text = is_string($layer['text'] ?? null) ? $layer['text'] : '';

        return '<text x="'.self::num(self::asNum($layer['x'] ?? 0)).'" y="'.self::num(self::asNum($layer['y'] ?? 0))
            .'" font-family="'.self::escapeAttr($family).'" font-size="'.self::num($size)
            .'" font-weight="'.self::escapeAttr($weight).'"'.$style.$fill.$stroke
            .' text-anchor="'.$align.'" dominant-baseline="'.$baseline.'"'.self::transformAttr($layer).'>'
            .self::escapeText($text).'</text>';
    }

    /** @param array<string,mixed> $layer */
    private static function imageSvg(array $layer): string
    {
        $sources = self::collectImageSources($layer);
        if ($sources === []) {
            throw new RuntimeException('image layer requires one of: src, data, buffer');
        }
        if (count($sources) > 1) {
            throw new RuntimeException('image layer accepts only one of: src, data, buffer');
        }
        if (isset($layer['src']) && is_string($layer['src'])) {
            $href = $layer['src'];
        } elseif (isset($layer['data']) && is_string($layer['data'])) {
            $href = str_starts_with($layer['data'], 'data:') ? $layer['data'] : 'data:'.$layer['data'];
        } else {
            $mime = is_string($layer['mimeType'] ?? null) ? $layer['mimeType'] : 'image/png';
            $buf = is_string($layer['buffer'] ?? null) ? $layer['buffer'] : '';
            $href = 'data:'.$mime.';base64,'.base64_encode($buf);
        }

        return '<image x="'.self::num(self::asNum($layer['x'] ?? 0))
            .'" y="'.self::num(self::asNum($layer['y'] ?? 0))
            .'" width="'.self::num(self::asNum($layer['width'] ?? 0))
            .'" height="'.self::num(self::asNum($layer['height'] ?? 0))
            .'" href="'.self::escapeAttr($href).'"'.self::transformAttr($layer).'/>';
    }

    /** @param array<string,mixed> $layer */
    private static function groupSvg(array $layer): string
    {
        $children = is_array($layer['children'] ?? null) ? $layer['children'] : [];
        $inner = '';
        foreach ($children as $child) {
            if (is_array($child)) {
                $inner .= self::layerToSvg($child);
            }
        }

        return '<g'.self::transformAttr($layer).'>'.$inner.'</g>';
    }

    /** @param array<string,mixed> $layer */
    private static function shapeAttrs(array $layer): string
    {
        $out = is_string($layer['fill'] ?? null) && $layer['fill'] !== ''
            ? ' fill="'.self::escapeAttr($layer['fill']).'"'
            : ' fill="none"';
        if (is_string($layer['stroke'] ?? null) && $layer['stroke'] !== '') {
            $out .= ' stroke="'.self::escapeAttr($layer['stroke']).'" stroke-width="'.self::num(self::asNum($layer['strokeWidth'] ?? 1)).'"';
        }

        return $out;
    }

    /** @param array<string,mixed> $t */
    private static function transformAttr(array $t): string
    {
        $parts = [];
        $tx = self::asFloat($t['x'] ?? 0);
        $ty = self::asFloat($t['y'] ?? 0);
        if ($tx != 0.0 || $ty != 0.0) {
            $parts[] = 'translate('.self::num(self::asNum($t['x'] ?? 0)).','.self::num(self::asNum($t['y'] ?? 0)).')';
        }
        $rot = self::asFloat($t['rotation'] ?? 0);
        if ($rot != 0.0) {
            $parts[] = 'rotate('.self::num(self::asNum($t['rotation'] ?? 0)).')';
        }
        if (array_key_exists('scaleX', $t) && $t['scaleX'] !== null || array_key_exists('scaleY', $t) && $t['scaleY'] !== null) {
            $parts[] = 'scale('.self::num(self::asNum($t['scaleX'] ?? 1)).','.self::num(self::asNum($t['scaleY'] ?? 1)).')';
        }
        $attr = '';
        if ($parts !== []) {
            $attr .= ' transform="'.implode(' ', $parts).'"';
        }
        if (isset($t['opacity']) && (is_int($t['opacity']) || is_float($t['opacity'])) && (float) $t['opacity'] !== 1.0) {
            $attr .= ' opacity="'.self::num($t['opacity']).'"';
        }

        return $attr;
    }

    /**
     * @param  array<string,mixed>  $layer
     * @param  (callable(string):mixed)|null  $loadImage
     */
    private static function drawLayer(object $ctx, array $layer, ?callable $loadImage): void
    {
        self::callCtx($ctx, 'save');
        self::applyCanvasTransform($ctx, $layer);

        $kind = is_string($layer['kind'] ?? null) ? $layer['kind'] : '';
        match ($kind) {
            'rect' => self::drawRect($ctx, $layer),
            'ellipse' => self::drawEllipse($ctx, $layer),
            'line' => self::drawLine($ctx, $layer),
            'path' => self::drawPath($ctx, $layer),
            'text' => self::drawText($ctx, $layer),
            'image' => self::drawImage($ctx, $layer, $loadImage),
            'group' => self::drawGroup($ctx, $layer, $loadImage),
            default => throw new RuntimeException('Unknown layer kind: '.json_encode($layer)),
        };

        self::callCtx($ctx, 'restore');
    }

    /** @param array<string,mixed> $t */
    private static function applyCanvasTransform(object $ctx, array $t): void
    {
        if (isset($t['opacity']) && (is_int($t['opacity']) || is_float($t['opacity']))) {
            self::setCtxProp($ctx, 'globalAlpha', (float) $t['opacity']);
        }
        $tx = self::asFloat($t['x'] ?? 0);
        $ty = self::asFloat($t['y'] ?? 0);
        if ($tx != 0.0 || $ty != 0.0) {
            self::callCtx($ctx, 'translate', $tx, $ty);
        }
        $rot = self::asFloat($t['rotation'] ?? 0);
        if ($rot != 0.0) {
            self::callCtx($ctx, 'rotate', ($rot * M_PI) / 180.0);
        }
        if ((array_key_exists('scaleX', $t) && $t['scaleX'] !== null) || (array_key_exists('scaleY', $t) && $t['scaleY'] !== null)) {
            self::callCtx($ctx, 'scale', self::asFloat($t['scaleX'] ?? 1), self::asFloat($t['scaleY'] ?? 1));
        }
    }

    /** @param array<string,mixed> $layer */
    private static function drawRect(object $ctx, array $layer): void
    {
        $x = self::asFloat($layer['x'] ?? 0);
        $y = self::asFloat($layer['y'] ?? 0);
        $w = self::asFloat($layer['width'] ?? 0);
        $h = self::asFloat($layer['height'] ?? 0);
        $r = self::asFloat($layer['radius'] ?? 0);

        self::callCtx($ctx, 'beginPath');
        if ($r > 0.0) {
            $rr = min($r, $w / 2.0, $h / 2.0);
            self::callCtx($ctx, 'moveTo', $x + $rr, $y);
            self::callCtx($ctx, 'lineTo', $x + $w - $rr, $y);
            self::callCtx($ctx, 'lineTo', $x + $w, $y + $rr);
            self::callCtx($ctx, 'lineTo', $x + $w, $y + $h - $rr);
            self::callCtx($ctx, 'lineTo', $x + $w - $rr, $y + $h);
            self::callCtx($ctx, 'lineTo', $x + $rr, $y + $h);
            self::callCtx($ctx, 'lineTo', $x, $y + $h - $rr);
            self::callCtx($ctx, 'lineTo', $x, $y + $rr);
            self::callCtx($ctx, 'closePath');
        } else {
            self::callCtx($ctx, 'rect', $x, $y, $w, $h);
        }
        self::paintFillAndStroke($ctx, $layer);
    }

    /** @param array<string,mixed> $layer */
    private static function drawEllipse(object $ctx, array $layer): void
    {
        $x = self::asFloat($layer['x'] ?? 0);
        $y = self::asFloat($layer['y'] ?? 0);
        $w = self::asFloat($layer['width'] ?? 0);
        $h = self::asFloat($layer['height'] ?? 0);
        self::callCtx($ctx, 'beginPath');
        self::callCtx($ctx, 'ellipse', $x + $w / 2.0, $y + $h / 2.0, $w / 2.0, $h / 2.0, 0.0, 0.0, M_PI * 2.0);
        self::paintFillAndStroke($ctx, $layer);
    }

    /** @param array<string,mixed> $layer */
    private static function drawLine(object $ctx, array $layer): void
    {
        self::callCtx($ctx, 'beginPath');
        self::callCtx($ctx, 'moveTo', self::asFloat($layer['x1'] ?? 0), self::asFloat($layer['y1'] ?? 0));
        self::callCtx($ctx, 'lineTo', self::asFloat($layer['x2'] ?? 0), self::asFloat($layer['y2'] ?? 0));
        $noFill = $layer;
        unset($noFill['fill']);
        self::paintFillAndStroke($ctx, $noFill);
    }

    /** @param array<string,mixed> $layer */
    private static function drawPath(object $ctx, array $layer): void
    {
        self::callCtx($ctx, 'beginPath');
        self::walkPathData($ctx, is_string($layer['d'] ?? null) ? $layer['d'] : '');
        self::paintFillAndStroke($ctx, $layer);
    }

    private static function walkPathData(object $ctx, string $d): void
    {
        preg_match_all('/[a-zA-Z]|-?\d+(?:\.\d+)?/', $d, $matches);
        $tokens = $matches[0];
        $len = count($tokens);
        $i = 0;
        $cx = 0.0;
        $cy = 0.0;
        $cmd = '';

        while ($i < $len) {
            $tok = $tokens[$i];
            if (preg_match('/^[a-zA-Z]$/', $tok) === 1) {
                $cmd = $tok;
                $i++;
                if ($cmd === 'Z' || $cmd === 'z') {
                    self::callCtx($ctx, 'closePath');
                }

                continue;
            }
            $n = static function () use ($tokens, &$i): float {
                $val = (float) ($tokens[$i] ?? 0);
                $i++;

                return $val;
            };
            switch ($cmd) {
                case 'M':
                    $x = $n();
                    $y = $n();
                    self::callCtx($ctx, 'moveTo', $x, $y);
                    $cx = $x;
                    $cy = $y;
                    $cmd = 'L';
                    break;
                case 'm':
                    $x = $cx + $n();
                    $y = $cy + $n();
                    self::callCtx($ctx, 'moveTo', $x, $y);
                    $cx = $x;
                    $cy = $y;
                    $cmd = 'l';
                    break;
                case 'L':
                    $x = $n();
                    $y = $n();
                    self::callCtx($ctx, 'lineTo', $x, $y);
                    $cx = $x;
                    $cy = $y;
                    break;
                case 'l':
                    $x = $cx + $n();
                    $y = $cy + $n();
                    self::callCtx($ctx, 'lineTo', $x, $y);
                    $cx = $x;
                    $cy = $y;
                    break;
                case 'H':
                    $x = $n();
                    self::callCtx($ctx, 'lineTo', $x, $cy);
                    $cx = $x;
                    break;
                case 'h':
                    $x = $cx + $n();
                    self::callCtx($ctx, 'lineTo', $x, $cy);
                    $cx = $x;
                    break;
                case 'V':
                    $y = $n();
                    self::callCtx($ctx, 'lineTo', $cx, $y);
                    $cy = $y;
                    break;
                case 'v':
                    $y = $cy + $n();
                    self::callCtx($ctx, 'lineTo', $cx, $y);
                    $cy = $y;
                    break;
                case 'Z':
                case 'z':
                    self::callCtx($ctx, 'closePath');
                    break;
                default:
                    $i++;
                    break;
            }
        }
    }

    /** @param array<string,mixed> $layer */
    private static function drawText(object $ctx, array $layer): void
    {
        $family = is_string($layer['fontFamily'] ?? null) ? $layer['fontFamily'] : 'sans-serif';
        $size = self::asNum($layer['fontSize'] ?? 16);
        $weightRaw = $layer['fontWeight'] ?? 'normal';
        $weight = is_string($weightRaw) || is_int($weightRaw) || is_float($weightRaw) ? (string) $weightRaw : 'normal';
        $style = ! empty($layer['italic']) ? 'italic ' : '';
        self::setCtxProp($ctx, 'font', "{$style}{$weight} {$size}px {$family}");
        self::setCtxProp($ctx, 'textAlign', is_string($layer['align'] ?? null) ? $layer['align'] : 'left');
        self::setCtxProp($ctx, 'textBaseline', is_string($layer['baseline'] ?? null) ? $layer['baseline'] : 'alphabetic');

        $x = self::asFloat($layer['x'] ?? 0);
        $y = self::asFloat($layer['y'] ?? 0);
        $text = is_string($layer['text'] ?? null) ? $layer['text'] : '';
        $hasFill = array_key_exists('fill', $layer) && $layer['fill'] !== null;
        $hasStroke = is_string($layer['stroke'] ?? null) && $layer['stroke'] !== '';

        if ($hasFill || ! $hasStroke) {
            self::setCtxProp($ctx, 'fillStyle', is_string($layer['fill'] ?? null) ? $layer['fill'] : '#000000');
            self::callCtx($ctx, 'fillText', $text, $x, $y);
        }
        if ($hasStroke) {
            self::setCtxProp($ctx, 'strokeStyle', $layer['stroke']);
            self::setCtxProp($ctx, 'lineWidth', self::asFloat($layer['strokeWidth'] ?? 1));
            self::callCtx($ctx, 'strokeText', $text, $x, $y);
        }
    }

    /**
     * @param  array<string,mixed>  $layer
     * @param  (callable(string):mixed)|null  $loadImage
     */
    private static function drawImage(object $ctx, array $layer, ?callable $loadImage): void
    {
        $sources = self::collectImageSources($layer);
        if ($sources === []) {
            throw new RuntimeException('image layer requires one of: src, data, buffer');
        }
        if (count($sources) > 1) {
            throw new RuntimeException('image layer accepts only one of: src, data, buffer');
        }
        $source = $sources[0];
        $handle = $loadImage !== null ? $loadImage($source) : $source;
        self::callCtx(
            $ctx,
            'drawImage',
            $handle,
            self::asFloat($layer['x'] ?? 0),
            self::asFloat($layer['y'] ?? 0),
            self::asFloat($layer['width'] ?? 0),
            self::asFloat($layer['height'] ?? 0)
        );
    }

    /**
     * @param  array<string,mixed>  $layer
     * @param  (callable(string):mixed)|null  $loadImage
     */
    private static function drawGroup(object $ctx, array $layer, ?callable $loadImage): void
    {
        $children = is_array($layer['children'] ?? null) ? $layer['children'] : [];
        foreach ($children as $child) {
            if (is_array($child)) {
                self::drawLayer($ctx, $child, $loadImage);
            }
        }
    }

    /** @param array<string,mixed> $layer */
    private static function paintFillAndStroke(object $ctx, array $layer): void
    {
        if (is_string($layer['fill'] ?? null) && $layer['fill'] !== '') {
            self::setCtxProp($ctx, 'fillStyle', $layer['fill']);
            self::callCtx($ctx, 'fill');
        }
        if (is_string($layer['stroke'] ?? null) && $layer['stroke'] !== '') {
            self::setCtxProp($ctx, 'strokeStyle', $layer['stroke']);
            self::setCtxProp($ctx, 'lineWidth', self::asFloat($layer['strokeWidth'] ?? 1));
            self::callCtx($ctx, 'stroke');
        }
    }

    /**
     * @param  array<string,mixed>  $layer
     * @return list<string>
     */
    private static function collectImageSources(array $layer): array
    {
        $sources = [];
        foreach (['src', 'data', 'buffer'] as $key) {
            if (array_key_exists($key, $layer) && $layer[$key] !== null) {
                $sources[] = is_string($layer[$key]) ? $layer[$key] : '';
            }
        }

        return $sources;
    }

    private static function buildPdf(int|float $width, int|float $height, string $contentStream, string $embeddedSvg): string
    {
        $objects = [];
        $offsets = [];
        $body = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";

        $pushObject = static function (string $content) use (&$objects, &$offsets, &$body): int {
            $id = count($objects) + 1;
            $offsets[] = strlen($body);
            $wrapped = "{$id} 0 obj\n{$content}\nendobj\n";
            $objects[] = $wrapped;
            $body .= $wrapped;

            return $id;
        };

        $catalogId = $pushObject('<< /Type /Catalog /Pages 2 0 R >>');
        $pagesId = $pushObject('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
        $pushObject(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 '.self::num($width).' '.self::num($height)
            .'] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>'
        );
        $pushObject('<< /Length '.strlen($contentStream)." >>\nstream\n{$contentStream}\nendstream");
        $pushObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
        $pushObject(
            '<< /Type /EmbeddedFile /Subtype /image#2Bsvg+xml /Length '.strlen($embeddedSvg)
            ." >>\nstream\n{$embeddedSvg}\nendstream"
        );

        $xrefStart = strlen($body);
        $size = count($objects) + 1;
        $body .= "xref\n0 {$size}\n0000000000 65535 f \n";
        foreach ($offsets as $offset) {
            $body .= str_pad((string) $offset, 10, '0', STR_PAD_LEFT)." 00000 n \n";
        }
        $body .= "trailer\n<< /Size {$size} /Root {$catalogId} 0 R /Info {$pagesId} 0 R >>\n";
        $body .= "startxref\n{$xrefStart}\n%%EOF\n";

        return $body;
    }

    /** @return array{0:float,1:float,2:float} */
    private static function parsePdfColor(string $color): array
    {
        if (preg_match('/^#(?:[\da-f]{3}|[\da-f]{6})$/i', $color) === 1) {
            $hex = substr($color, 1);
            if (strlen($hex) === 3) {
                return [
                    ((int) hexdec($hex[0].$hex[0])) / 255.0,
                    ((int) hexdec($hex[1].$hex[1])) / 255.0,
                    ((int) hexdec($hex[2].$hex[2])) / 255.0,
                ];
            }

            return [
                ((int) hexdec(substr($hex, 0, 2))) / 255.0,
                ((int) hexdec(substr($hex, 2, 2))) / 255.0,
                ((int) hexdec(substr($hex, 4, 2))) / 255.0,
            ];
        }
        if (preg_match('/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/', $color, $m) === 1) {
            return [((int) $m[1]) / 255.0, ((int) $m[2]) / 255.0, ((int) $m[3]) / 255.0];
        }

        return [1.0, 1.0, 1.0];
    }

    private static function escapePdfString(string $value): string
    {
        return str_replace(['\\', '(', ')'], ['\\\\', '\\(', '\\)'], $value);
    }

    private static function num(int|float $value): string
    {
        $f = (float) $value;
        if (is_finite($f) && floor($f) === $f) {
            return (string) (int) $f;
        }
        $s = number_format($f, 4, '.', '');

        return rtrim(rtrim($s, '0'), '.');
    }

    private static function escapeAttr(string $value): string
    {
        return strtr($value, ['&' => '&amp;', '"' => '&quot;', '<' => '&lt;']);
    }

    private static function escapeText(string $value): string
    {
        return strtr($value, ['&' => '&amp;', '<' => '&lt;', '>' => '&gt;']);
    }

    private static function asFloat(mixed $value): float
    {
        return is_int($value) || is_float($value) ? (float) $value : 0.0;
    }

    private static function asNum(mixed $value): int|float
    {
        return is_int($value) || is_float($value) ? $value : 0;
    }

    private static function callCtx(object $ctx, string $method, mixed ...$args): void
    {
        /** @var callable $fn */
        $fn = [$ctx, $method];
        $fn(...$args);
    }

    private static function setCtxProp(object $ctx, string $prop, mixed $value): void
    {
        $ctx->{$prop} = $value;
    }

    /**
     * @return array{error:string}|array{doc:CanvasDocument,options:RenderOptions}
     */
    private static function parseRequestBody(mixed $body): array
    {
        if (! self::isRecord($body)) {
            return ['error' => 'Request body must be a JSON object'];
        }
        $docRaw = $body['doc'] ?? $body['document'] ?? null;
        if (! self::isRecord($docRaw)) {
            return ['error' => 'Request body must contain `doc` (the canvas document)'];
        }
        if (! isset($docRaw['layers']) || ! is_array($docRaw['layers']) || ! array_is_list($docRaw['layers'])) {
            return ['error' => 'doc.layers must be an array'];
        }
        if (
            ! (is_int($docRaw['width'] ?? null) || is_float($docRaw['width'] ?? null))
            || ! (is_int($docRaw['height'] ?? null) || is_float($docRaw['height'] ?? null))
        ) {
            return ['error' => 'doc.width and doc.height must be numbers'];
        }
        $optionsRaw = self::isRecord($body['options'] ?? null) ? $body['options'] : [];
        $format = $optionsRaw['format'] ?? null;
        if ($format !== 'png' && $format !== 'svg' && $format !== 'pdf') {
            return ['error' => 'options.format must be one of: png, svg, pdf'];
        }
        $width = $docRaw['width'];
        $height = $docRaw['height'];
        $background = $docRaw['background'] ?? null;
        if (! is_finite((float) $width) || ! is_finite((float) $height) || ($background !== null && ! is_string($background))) {
            return ['error' => 'doc dimensions and background must be valid'];
        }
        foreach ($docRaw['layers'] as $layer) {
            if (! self::isLayer($layer, 0)) {
                return ['error' => 'doc.layers contains a malformed layer'];
            }
        }
        $outW = $optionsRaw['width'] ?? null;
        $outH = $optionsRaw['height'] ?? null;
        $dpi = $optionsRaw['dpi'] ?? null;
        if (! self::isOptionalNumber($outW) || ! self::isOptionalNumber($outH) || ! self::isOptionalNumber($dpi)) {
            return ['error' => 'options.width, options.height and options.dpi must be numbers'];
        }

        /** @var list<array<string,mixed>> $layers */
        $layers = $docRaw['layers'];
        $doc = ['width' => $width, 'height' => $height, 'layers' => $layers];
        if (is_string($background)) {
            $doc['background'] = $background;
        }
        $options = ['format' => $format];
        if (is_int($outW) || is_float($outW)) {
            $options['width'] = $outW;
        }
        if (is_int($outH) || is_float($outH)) {
            $options['height'] = $outH;
        }
        if (is_int($dpi) || is_float($dpi)) {
            $options['dpi'] = $dpi;
        }

        return ['doc' => $doc, 'options' => $options];
    }

    /** @phpstan-assert-if-true array<string,mixed> $value */
    private static function isRecord(mixed $value): bool
    {
        return is_array($value) && ($value === [] || ! array_is_list($value));
    }

    /** @phpstan-assert-if-true int|float $value */
    private static function isNumber(mixed $value): bool
    {
        return (is_int($value) || is_float($value)) && is_finite((float) $value);
    }

    private static function isOptionalNumber(mixed $value): bool
    {
        return $value === null || self::isNumber($value);
    }

    private static function isOptionalString(mixed $value): bool
    {
        return $value === null || is_string($value);
    }

    private static function isLayer(mixed $value, int $depth): bool
    {
        if ($depth >= 32 || ! self::isRecord($value)) {
            return false;
        }
        foreach (['x', 'y', 'rotation', 'scaleX', 'scaleY', 'opacity'] as $k) {
            if (! self::isOptionalNumber($value[$k] ?? null)) {
                return false;
            }
        }
        $kind = $value['kind'] ?? null;
        if ($kind === 'group') {
            if (! isset($value['children']) || ! is_array($value['children']) || ! array_is_list($value['children'])) {
                return false;
            }
            foreach ($value['children'] as $child) {
                if (! self::isLayer($child, $depth + 1)) {
                    return false;
                }
            }

            return true;
        }
        if ($kind === 'image') {
            $sources = 0;
            foreach (['src', 'data', 'buffer'] as $k) {
                if (array_key_exists($k, $value) && $value[$k] !== null) {
                    $sources++;
                }
            }

            return self::isNumber($value['x'] ?? null)
                && self::isNumber($value['y'] ?? null)
                && self::isNumber($value['width'] ?? null)
                && self::isNumber($value['height'] ?? null)
                && self::isOptionalString($value['src'] ?? null)
                && self::isOptionalString($value['data'] ?? null)
                && self::isOptionalString($value['mimeType'] ?? null)
                && self::isOptionalString($value['buffer'] ?? null)
                && $sources === 1;
        }
        if (
            ! self::isOptionalString($value['fill'] ?? null)
            || ! self::isOptionalString($value['stroke'] ?? null)
            || ! self::isOptionalNumber($value['strokeWidth'] ?? null)
        ) {
            return false;
        }

        return match ($kind) {
            'rect' => self::isNumber($value['x'] ?? null)
                && self::isNumber($value['y'] ?? null)
                && self::isNumber($value['width'] ?? null)
                && self::isNumber($value['height'] ?? null)
                && self::isOptionalNumber($value['radius'] ?? null),
            'ellipse' => self::isNumber($value['x'] ?? null)
                && self::isNumber($value['y'] ?? null)
                && self::isNumber($value['width'] ?? null)
                && self::isNumber($value['height'] ?? null),
            'line' => self::isNumber($value['x1'] ?? null)
                && self::isNumber($value['y1'] ?? null)
                && self::isNumber($value['x2'] ?? null)
                && self::isNumber($value['y2'] ?? null),
            'path' => is_string($value['d'] ?? null),
            'text' => self::isNumber($value['x'] ?? null)
                && self::isNumber($value['y'] ?? null)
                && is_string($value['text'] ?? null)
                && self::isOptionalString($value['fontFamily'] ?? null)
                && self::isOptionalNumber($value['fontSize'] ?? null)
                && (is_string($value['fontWeight'] ?? null) || self::isOptionalNumber($value['fontWeight'] ?? null))
                && (! array_key_exists('italic', $value) || $value['italic'] === null || is_bool($value['italic']))
                && in_array($value['align'] ?? null, [null, 'left', 'center', 'right'], true)
                && in_array($value['baseline'] ?? null, [null, 'top', 'middle', 'alphabetic', 'bottom'], true),
            default => false,
        };
    }
}
