<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use Molecule\Bonds;
use RuntimeException;
use Throwable;

/**
 * Pure-PHP layered-image RGBA compositor, CSS color parser, blend modes, and HTTP handler.
 *
 * @phpstan-type Rgba array{r:int,g:int,b:int,a:int}
 * @phpstan-type RawImage array{data:string,width:int,height:int}
 * @phpstan-type LayerPosition array{x:int|float,y:int|float,width?:int|float,height?:int|float}
 * @phpstan-type GradientStop array{offset:int|float,color:string}
 * @phpstan-type Gradient array{type:string,x0?:int|float,y0?:int|float,x1?:int|float,y1?:int|float,cx?:int|float,cy?:int|float,r?:int|float,stops:list<GradientStop>}
 * @phpstan-type LayerMask array{data:string,width:int,height:int}
 * @phpstan-type Layer array{kind:string,position:LayerPosition,opacity?:int|float,blendMode?:string,mask?:LayerMask,src?:string,color?:string,gradient?:Gradient}
 * @phpstan-type LayeredImage array{width:int,height:int,background?:string,layers:list<Layer>}
 * @phpstan-type CompositeOptions array{format?:string,quality?:int|float,resize?:array{width?:int|float,height?:int|float}}
 * @phpstan-type RasterCodecLike RasterCodec|array{decode:callable(string):RawImage,encode:callable(RawImage,string,?int):string,resizeRaw:callable(RawImage,int,int):RawImage}
 * @phpstan-type CompositorDependencies array{raster?:RasterCodecLike,bonds?:Bonds}
 * @phpstan-type CompositeRequest array{body:mixed}
 * @phpstan-type CompositeResponse array{
 *   setHeader:callable(string,string):void,
 *   setStatus:callable(int):void,
 *   sendBuffer:callable(string):void,
 *   sendJson:callable(mixed):void
 * }
 */
final class ImageCompositor
{
    public function __construct(private readonly ?Bonds $bonds = null) {}

    /** @return Rgba|null */
    public static function parseCssColor(string $input): ?array
    {
        if ($input === '') {
            return null;
        }
        $value = strtolower(trim($input));
        if ($value === 'transparent') {
            return ['r' => 0, 'g' => 0, 'b' => 0, 'a' => 0];
        }
        if ($value === 'black') {
            return ['r' => 0, 'g' => 0, 'b' => 0, 'a' => 255];
        }
        if ($value === 'white') {
            return ['r' => 255, 'g' => 255, 'b' => 255, 'a' => 255];
        }
        if (preg_match('/^#([0-9a-f]{3,8})$/i', $value, $hex) === 1) {
            return self::parseHex($hex[1]);
        }
        if (preg_match('/^rgba?\(\s*([^)]+)\)$/i', $value, $rgb) === 1) {
            return self::parseRgbFunc($rgb[1]);
        }

        return null;
    }

    public static function clamp(int|float $value, int|float $lo, int|float $hi): int|float
    {
        return $value < $lo ? $lo : ($value > $hi ? $hi : $value);
    }

    /**
     * @param  Rgba  $a
     * @param  Rgba  $b
     * @return Rgba
     */
    public static function lerpRgba(array $a, array $b, float $t): array
    {
        $k = (float) self::clamp($t, 0.0, 1.0);

        return [
            'r' => self::jsRound($a['r'] + ($b['r'] - $a['r']) * $k),
            'g' => self::jsRound($a['g'] + ($b['g'] - $a['g']) * $k),
            'b' => self::jsRound($a['b'] + ($b['b'] - $a['b']) * $k),
            'a' => self::jsRound($a['a'] + ($b['a'] - $a['a']) * $k),
        ];
    }

    public static function blendChannel(string $mode, int $s, int $d): int
    {
        return match ($mode) {
            'normal' => $s,
            'multiply' => self::jsRound(($s * $d) / 255.0),
            'screen' => self::jsRound(255.0 - ((255 - $s) * (255 - $d)) / 255.0),
            'overlay' => $d < 128
                ? self::jsRound((2 * $s * $d) / 255.0)
                : self::jsRound(255.0 - (2 * (255 - $s) * (255 - $d)) / 255.0),
            default => throw new RuntimeException("Unsupported blend mode: {$mode}"),
        };
    }

    public static function composePixel(
        string $mode,
        float $srcOpacity,
        string &$dst,
        int $dstOffset,
        string $src,
        int $srcOffset,
    ): void {
        $sR = ord($src[$srcOffset]);
        $sG = ord($src[$srcOffset + 1]);
        $sB = ord($src[$srcOffset + 2]);
        $sAByte = ord($src[$srcOffset + 3]);

        $sA = ($sAByte / 255.0) * (float) self::clamp($srcOpacity, 0.0, 1.0);
        if ($sA <= 0.0) {
            return;
        }

        $dR = ord($dst[$dstOffset]);
        $dG = ord($dst[$dstOffset + 1]);
        $dB = ord($dst[$dstOffset + 2]);
        $dAByte = ord($dst[$dstOffset + 3]);
        $dA = $dAByte / 255.0;

        $bR = self::blendChannel($mode, $sR, $dR);
        $bG = self::blendChannel($mode, $sG, $dG);
        $bB = self::blendChannel($mode, $sB, $dB);

        $outA = $sA + $dA * (1.0 - $sA);
        if ($outA <= 0.0) {
            $dst[$dstOffset] = "\x00";
            $dst[$dstOffset + 1] = "\x00";
            $dst[$dstOffset + 2] = "\x00";
            $dst[$dstOffset + 3] = "\x00";

            return;
        }

        $outR = ($bR * $sA + $dR * $dA * (1.0 - $sA)) / $outA;
        $outG = ($bG * $sA + $dG * $dA * (1.0 - $sA)) / $outA;
        $outB = ($bB * $sA + $dB * $dA * (1.0 - $sA)) / $outA;

        $dst[$dstOffset] = chr((int) self::clamp(self::jsRound($outR), 0, 255));
        $dst[$dstOffset + 1] = chr((int) self::clamp(self::jsRound($outG), 0, 255));
        $dst[$dstOffset + 2] = chr((int) self::clamp(self::jsRound($outB), 0, 255));
        $dst[$dstOffset + 3] = chr((int) self::clamp(self::jsRound($outA * 255.0), 0, 255));
    }

    /**
     * @param  LayeredImage  $doc
     * @param  RasterCodecLike  $raster
     * @return RawImage
     */
    public static function compositeRgba(array $doc, RasterCodec|array $raster): array
    {
        $w = $doc['width'];
        $h = $doc['height'];
        if ($w <= 0) {
            throw new RuntimeException('LayeredImage.width must be a positive integer');
        }
        if ($h <= 0) {
            throw new RuntimeException('LayeredImage.height must be a positive integer');
        }

        $base = [
            'data' => str_repeat("\x00", $w * $h * 4),
            'width' => $w,
            'height' => $h,
        ];

        if (isset($doc['background']) && $doc['background'] !== '') {
            $bgColor = self::parseCssColor($doc['background']) ?? ['r' => 0, 'g' => 0, 'b' => 0, 'a' => 0];
            self::fillRect($base, $bgColor, 0, 0, $w, $h);
        }

        foreach ($doc['layers'] as $layer) {
            $layerRaster = self::rasterizeLayer($layer, $raster);
            if ($layerRaster === null) {
                continue;
            }
            if (isset($layer['mask'])) {
                self::applyMask($layerRaster, $layer['mask']);
            }
            self::paintLayer($base, $layerRaster, $layer);
        }

        return $base;
    }

    /**
     * @param  LayeredImage  $doc
     * @param  CompositeOptions  $options
     * @param  CompositorDependencies  $deps
     */
    public static function compositeImage(array $doc, array $options = [], array $deps = []): string
    {
        $raster = $deps['raster'] ?? self::getRasterCodec($deps['bonds'] ?? null);
        $format = $options['format'] ?? 'png';

        $flat = self::compositeRgba($doc, $raster);

        if (isset($options['resize'])) {
            $targetW = (int) ($options['resize']['width'] ?? $flat['width']);
            $targetH = (int) ($options['resize']['height'] ?? $flat['height']);
            if ($targetW !== $flat['width'] || $targetH !== $flat['height']) {
                $flat = self::codecResizeRaw($raster, $flat, $targetW, $targetH);
            }
        }

        $quality = isset($options['quality']) ? (int) $options['quality'] : null;

        return self::codecEncode($raster, $flat, $format, $quality);
    }

    /**
     * Instance helper forwarding the bound {@see Bonds} container when `deps['raster']` is omitted.
     *
     * @param  LayeredImage  $doc
     * @param  CompositeOptions  $options
     * @param  CompositorDependencies  $deps
     */
    public function composite(array $doc, array $options = [], array $deps = []): string
    {
        if (! isset($deps['bonds']) && $this->bonds !== null) {
            $deps['bonds'] = $this->bonds;
        }

        return self::compositeImage($doc, $options, $deps);
    }

    /** @return RasterCodecLike */
    public static function getRasterCodec(?Bonds $bonds = null): RasterCodec|array
    {
        $provider = $bonds?->get('image');
        if ($provider === null) {
            throw new RuntimeException(
                'No image provider bonded. Call bond("image", provider) at startup, or pass deps.raster explicitly.'
            );
        }
        if (! self::isRasterCodec($provider)) {
            throw new RuntimeException(
                'Bonded image provider does not expose decode/encode/resizeRaw. Pass deps.raster explicitly, or extend your image bond.'
            );
        }

        /** @var RasterCodecLike $provider */
        return $provider;
    }

    public static function isRasterCodec(mixed $value): bool
    {
        if ($value instanceof RasterCodec) {
            return true;
        }
        if (is_object($value)) {
            return method_exists($value, 'decode')
                && method_exists($value, 'encode')
                && method_exists($value, 'resizeRaw');
        }
        if (is_array($value)) {
            return isset($value['decode'], $value['encode'], $value['resizeRaw'])
                && is_callable($value['decode'])
                && is_callable($value['encode'])
                && is_callable($value['resizeRaw']);
        }

        return false;
    }

    public static function contentTypeForFormat(string $format): string
    {
        return match ($format) {
            'png' => 'image/png',
            'jpeg' => 'image/jpeg',
            'webp' => 'image/webp',
            default => throw new RuntimeException("Unsupported format: {$format}"),
        };
    }

    public static function extensionForFormat(string $format): string
    {
        return match ($format) {
            'png' => 'png',
            'jpeg' => 'jpg',
            'webp' => 'webp',
            default => throw new RuntimeException("Unsupported format: {$format}"),
        };
    }

    /**
     * @param  array{
     *   validate?:callable(LayeredImage,CompositeOptions):void,
     *   filename?:string,
     *   deps?:CompositorDependencies
     * }  $handlerOptions
     * @return Closure(CompositeRequest, CompositeResponse): void
     */
    public static function createImageCompositeHandler(array $handlerOptions = []): Closure
    {
        $baseFilename = $handlerOptions['filename'] ?? 'composite';
        $validate = $handlerOptions['validate'] ?? null;
        $deps = $handlerOptions['deps'] ?? [];

        return static function (array $req, array $res) use ($baseFilename, $validate, $deps): void {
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

            $buffer = self::compositeImage($doc, $options, $deps);
            $format = $options['format'] ?? 'png';
            $contentType = self::contentTypeForFormat($format);
            $extension = self::extensionForFormat($format);

            $res['setHeader']('Content-Type', $contentType);
            $res['setHeader']('Content-Disposition', "attachment; filename=\"{$baseFilename}.{$extension}\"");
            $res['setHeader']('Content-Length', (string) strlen($buffer));
            $res['setStatus'](200);
            $res['sendBuffer']($buffer);
        };
    }

    /**
     * Built-in pure-PHP PNG + nearest-neighbor raster codec (zero GD dependency).
     */
    public static function createPurePhpPngCodec(): RasterCodec
    {
        return new class implements RasterCodec
        {
            public function decode(string $buffer): array
            {
                return ImageCompositor::decodePng($buffer);
            }

            public function encode(array $raw, string $format, ?int $quality = null): string
            {
                if ($format !== 'png') {
                    throw new RuntimeException("Pure-PHP codec only encodes png (got {$format})");
                }

                return ImageCompositor::encodePng($raw);
            }

            public function resizeRaw(array $raw, int $width, int $height): array
            {
                $dstW = max(1, $width);
                $dstH = max(1, $height);
                $srcW = $raw['width'];
                $srcH = $raw['height'];
                $src = $raw['data'];
                $out = str_repeat("\x00", $dstW * $dstH * 4);
                for ($y = 0; $y < $dstH; $y++) {
                    $sy = min($srcH - 1, (int) floor(($y / $dstH) * $srcH));
                    for ($x = 0; $x < $dstW; $x++) {
                        $sx = min($srcW - 1, (int) floor(($x / $dstW) * $srcW));
                        $sOff = ($sy * $srcW + $sx) * 4;
                        $dOff = ($y * $dstW + $x) * 4;
                        $out[$dOff] = $src[$sOff];
                        $out[$dOff + 1] = $src[$sOff + 1];
                        $out[$dOff + 2] = $src[$sOff + 2];
                        $out[$dOff + 3] = $src[$sOff + 3];
                    }
                }

                return ['data' => $out, 'width' => $dstW, 'height' => $dstH];
            }
        };
    }

    /**
     * Pure-PHP RGBA PNG encoder (uses ext-zlib).
     *
     * @param  RawImage  $raw
     */
    public static function encodePng(array $raw): string
    {
        $w = $raw['width'];
        $h = $raw['height'];
        $data = $raw['data'];
        $stride = $w * 4;
        $scanlines = '';
        for ($y = 0; $y < $h; $y++) {
            $scanlines .= "\x00".substr($data, $y * $stride, $stride);
        }
        $idat = gzcompress($scanlines);
        if (! is_string($idat)) {
            throw new RuntimeException('Failed to compress PNG data');
        }
        $ihdr = pack('NNCCCCC', $w, $h, 8, 6, 0, 0, 0);
        $chunk = static fn (string $type, string $body): string => pack('N', strlen($body)).$type.$body.pack('N', crc32($type.$body));

        return "\x89PNG\r\n\x1A\n".$chunk('IHDR', $ihdr).$chunk('IDAT', $idat).$chunk('IEND', '');
    }

    /**
     * Pure-PHP RGBA/RGB PNG decoder (uses ext-zlib).
     *
     * @return RawImage
     */
    public static function decodePng(string $bytes): array
    {
        if (! str_starts_with($bytes, "\x89PNG\r\n\x1A\n")) {
            throw new RuntimeException('Invalid PNG signature');
        }
        $len = strlen($bytes);
        $offset = 8;
        $w = 0;
        $h = 0;
        $colorType = 6;
        $idat = '';
        while ($offset + 8 <= $len) {
            $hdr = unpack('Nlen/a4type', substr($bytes, $offset, 8));
            if (! is_array($hdr)) {
                break;
            }
            $cLen = (int) $hdr['len'];
            $cType = (string) $hdr['type'];
            $body = substr($bytes, $offset + 8, $cLen);
            $offset += 12 + $cLen;
            if ($cType === 'IHDR' && strlen($body) >= 13) {
                $u = unpack('Nw/Nh/Cdepth/Ccolor', $body);
                if (is_array($u)) {
                    $w = (int) $u['w'];
                    $h = (int) $u['h'];
                    $colorType = (int) $u['color'];
                }
            } elseif ($cType === 'IDAT') {
                $idat .= $body;
            } elseif ($cType === 'IEND') {
                break;
            }
        }
        if ($w <= 0 || $h <= 0 || $idat === '') {
            throw new RuntimeException('Invalid PNG chunks');
        }
        $raw = @gzuncompress($idat);
        if (! is_string($raw)) {
            throw new RuntimeException('Failed to decompress PNG');
        }
        $channels = match ($colorType) {
            0 => 1,
            2 => 3,
            4 => 2,
            6 => 4,
            default => throw new RuntimeException("Unsupported PNG color type: {$colorType}"),
        };
        $stride = $w * $channels;
        $prev = array_fill(0, $stride, 0);
        $pos = 0;
        $out = '';
        for ($y = 0; $y < $h; $y++) {
            $filter = ord($raw[$pos++] ?? "\x00");
            $cur = [];
            for ($i = 0; $i < $stride; $i++) {
                $x = ord($raw[$pos++] ?? "\x00");
                $a = $i >= $channels ? $cur[$i - $channels] : 0;
                $b = $prev[$i];
                $c = $i >= $channels ? $prev[$i - $channels] : 0;
                $cur[$i] = match ($filter) {
                    0 => $x,
                    1 => ($x + $a) & 0xFF,
                    2 => ($x + $b) & 0xFF,
                    3 => ($x + intdiv($a + $b, 2)) & 0xFF,
                    4 => ($x + self::paeth($a, $b, $c)) & 0xFF,
                    default => $x,
                };
            }
            $prev = $cur;
            for ($x = 0; $x < $w; $x++) {
                if ($colorType === 6) {
                    $idx = $x * 4;
                    $out .= chr($cur[$idx]).chr($cur[$idx + 1]).chr($cur[$idx + 2]).chr($cur[$idx + 3]);
                } elseif ($colorType === 2) {
                    $idx = $x * 3;
                    $out .= chr($cur[$idx]).chr($cur[$idx + 1]).chr($cur[$idx + 2])."\xFF";
                } elseif ($colorType === 4) {
                    $idx = $x * 2;
                    $v = chr($cur[$idx]);
                    $out .= $v.$v.$v.chr($cur[$idx + 1]);
                } else {
                    $v = chr($cur[$x]);
                    $out .= $v.$v.$v."\xFF";
                }
            }
        }

        return ['data' => $out, 'width' => $w, 'height' => $h];
    }

    private static function paeth(int $a, int $b, int $c): int
    {
        $p = $a + $b - $c;
        $pa = abs($p - $a);
        $pb = abs($p - $b);
        $pc = abs($p - $c);
        if ($pa <= $pb && $pa <= $pc) {
            return $a;
        }

        return $pb <= $pc ? $b : $c;
    }

    /** @return Rgba|null */
    private static function parseHex(string $body): ?array
    {
        $len = strlen($body);
        if ($len === 3 || $len === 4) {
            return [
                'r' => (int) hexdec($body[0].$body[0]),
                'g' => (int) hexdec($body[1].$body[1]),
                'b' => (int) hexdec($body[2].$body[2]),
                'a' => $len === 4 ? (int) hexdec($body[3].$body[3]) : 255,
            ];
        }
        if ($len === 6 || $len === 8) {
            return [
                'r' => (int) hexdec(substr($body, 0, 2)),
                'g' => (int) hexdec(substr($body, 2, 2)),
                'b' => (int) hexdec(substr($body, 4, 2)),
                'a' => $len === 8 ? (int) hexdec(substr($body, 6, 2)) : 255,
            ];
        }

        return null;
    }

    /** @return Rgba|null */
    private static function parseRgbFunc(string $body): ?array
    {
        $parts = preg_split('/[\s,\/]+/', trim($body), -1, PREG_SPLIT_NO_EMPTY);
        if ($parts === false || count($parts) < 3 || count($parts) > 4) {
            return null;
        }
        $r = self::parseChannel($parts[0]);
        $g = self::parseChannel($parts[1]);
        $b = self::parseChannel($parts[2]);
        $a = count($parts) === 4 ? self::parseAlpha($parts[3]) : 255;
        if ($r === null || $g === null || $b === null || $a === null) {
            return null;
        }

        return ['r' => $r, 'g' => $g, 'b' => $b, 'a' => $a];
    }

    private static function parseChannel(string $token): ?int
    {
        if (str_ends_with($token, '%')) {
            $raw = substr($token, 0, -1);
            if (! is_numeric($raw)) {
                return null;
            }
            $pct = (float) $raw;

            return self::jsRound(($pct / 100.0) * 255.0);
        }
        if (! is_numeric($token)) {
            return null;
        }
        $n = (float) $token;

        return (int) self::clamp(self::jsRound($n), 0, 255);
    }

    private static function parseAlpha(string $token): ?int
    {
        if (str_ends_with($token, '%')) {
            $raw = substr($token, 0, -1);
            if (! is_numeric($raw)) {
                return null;
            }
            $pct = (float) $raw;

            return self::jsRound(($pct / 100.0) * 255.0);
        }
        if (! is_numeric($token)) {
            return null;
        }
        $n = (float) $token;

        return (int) self::clamp(self::jsRound($n * 255.0), 0, 255);
    }

    private static function jsRound(float $value): int
    {
        return (int) floor($value + 0.5);
    }

    /**
     * @param  Layer  $layer
     * @param  RasterCodecLike  $raster
     * @return RawImage|null
     */
    private static function rasterizeLayer(array $layer, RasterCodec|array $raster): ?array
    {
        return match ($layer['kind']) {
            'image' => self::rasterizeImageLayer($layer, $raster),
            'fill' => self::rasterizeFillLayer($layer),
            'gradient' => self::rasterizeGradientLayer($layer),
            default => null,
        };
    }

    /**
     * @param  Layer  $layer
     * @param  RasterCodecLike  $raster
     * @return RawImage|null
     */
    private static function rasterizeImageLayer(array $layer, RasterCodec|array $raster): ?array
    {
        $decoded = self::codecDecode($raster, $layer['src'] ?? '');
        $targetW = isset($layer['position']['width']) ? (int) $layer['position']['width'] : $decoded['width'];
        $targetH = isset($layer['position']['height']) ? (int) $layer['position']['height'] : $decoded['height'];
        if ($targetW <= 0 || $targetH <= 0) {
            return null;
        }
        if ($targetW === $decoded['width'] && $targetH === $decoded['height']) {
            return $decoded;
        }

        return self::codecResizeRaw($raster, $decoded, $targetW, $targetH);
    }

    /**
     * @param  Layer  $layer
     * @return RawImage|null
     */
    private static function rasterizeFillLayer(array $layer): ?array
    {
        $w = max(0, (int) floor((float) ($layer['position']['width'] ?? 0)));
        $h = max(0, (int) floor((float) ($layer['position']['height'] ?? 0)));
        if ($w <= 0 || $h <= 0) {
            return null;
        }
        $out = ['data' => str_repeat("\x00", $w * $h * 4), 'width' => $w, 'height' => $h];
        $color = self::parseCssColor($layer['color'] ?? '') ?? ['r' => 0, 'g' => 0, 'b' => 0, 'a' => 0];
        self::fillRect($out, $color, 0, 0, $w, $h);

        return $out;
    }

    /**
     * @param  Layer  $layer
     * @return RawImage|null
     */
    private static function rasterizeGradientLayer(array $layer): ?array
    {
        $w = max(0, (int) floor((float) ($layer['position']['width'] ?? 0)));
        $h = max(0, (int) floor((float) ($layer['position']['height'] ?? 0)));
        if ($w <= 0 || $h <= 0 || ! isset($layer['gradient'])) {
            return null;
        }
        $out = ['data' => str_repeat("\x00", $w * $h * 4), 'width' => $w, 'height' => $h];
        self::paintGradient($out, $layer['gradient']);

        return $out;
    }

    /**
     * @param  RawImage  $out
     * @param  Gradient  $gradient
     */
    private static function paintGradient(array &$out, array $gradient): void
    {
        $stops = $gradient['stops'];
        if ($stops === []) {
            return;
        }
        usort($stops, static fn (array $a, array $b): int => $a['offset'] <=> $b['offset']);
        $parsed = [];
        foreach ($stops as $s) {
            $parsed[] = [
                'offset' => (float) self::clamp((float) $s['offset'], 0.0, 1.0),
                'color' => self::parseCssColor($s['color']) ?? ['r' => 0, 'g' => 0, 'b' => 0, 'a' => 0],
            ];
        }
        $w = $out['width'];
        $h = $out['height'];
        $data = $out['data'];
        for ($y = 0; $y < $h; $y++) {
            for ($x = 0; $x < $w; $x++) {
                $t = self::sampleGradient($gradient, $x, $y, $w, $h);
                $c = self::colorAtOffset($parsed, $t);
                $off = ($y * $w + $x) * 4;
                $data[$off] = chr($c['r']);
                $data[$off + 1] = chr($c['g']);
                $data[$off + 2] = chr($c['b']);
                $data[$off + 3] = chr($c['a']);
            }
        }
        $out['data'] = $data;
    }

    /** @param Gradient $gradient */
    private static function sampleGradient(array $gradient, int $x, int $y, int $width, int $height): float
    {
        if ($gradient['type'] === 'linear') {
            $x0 = (float) ($gradient['x0'] ?? 0) * $width;
            $y0 = (float) ($gradient['y0'] ?? 0) * $height;
            $x1 = (float) ($gradient['x1'] ?? 0) * $width;
            $y1 = (float) ($gradient['y1'] ?? 0) * $height;
            $dx = $x1 - $x0;
            $dy = $y1 - $y0;
            $len2 = $dx * $dx + $dy * $dy;
            if ($len2 === 0.0) {
                return 0.0;
            }
            $px = $x - $x0;
            $py = $y - $y0;

            return (float) self::clamp(($px * $dx + $py * $dy) / $len2, 0.0, 1.0);
        }

        $cx = (float) ($gradient['cx'] ?? 0) * $width;
        $cy = (float) ($gradient['cy'] ?? 0) * $height;
        $r = (float) ($gradient['r'] ?? 0) * max($width, $height);
        if ($r <= 0.0) {
            return 1.0;
        }
        $dx = $x - $cx;
        $dy = $y - $cy;

        return (float) self::clamp(sqrt($dx * $dx + $dy * $dy) / $r, 0.0, 1.0);
    }

    /**
     * @param  non-empty-list<array{offset:float,color:Rgba}>  $stops
     * @return Rgba
     */
    private static function colorAtOffset(array $stops, float $t): array
    {
        $cnt = count($stops);
        if ($cnt === 1 || $t <= $stops[0]['offset']) {
            return $stops[0]['color'];
        }
        if ($t >= $stops[$cnt - 1]['offset']) {
            return $stops[$cnt - 1]['color'];
        }
        for ($i = 0; $i < $cnt - 1; $i++) {
            $a = $stops[$i];
            $b = $stops[$i + 1];
            if ($t >= $a['offset'] && $t <= $b['offset']) {
                $span = $b['offset'] - $a['offset'];
                $k = ($t - $a['offset']) / ($span === 0.0 ? 1.0 : $span);

                return self::lerpRgba($a['color'], $b['color'], $k);
            }
        }

        return $stops[$cnt - 1]['color'];
    }

    /**
     * @param  RawImage  $raster
     * @param  LayerMask  $mask
     */
    private static function applyMask(array &$raster, array $mask): void
    {
        $rw = $raster['width'];
        $rh = $raster['height'];
        $mw = $mask['width'];
        $mh = $mask['height'];
        $sameSize = ($mw === $rw && $mh === $rh);
        $data = $raster['data'];
        $mData = $mask['data'];

        for ($y = 0; $y < $rh; $y++) {
            for ($x = 0; $x < $rw; $x++) {
                $off = ($y * $rw + $x) * 4;
                if ($sameSize) {
                    $mx = $x;
                    $my = $y;
                } else {
                    $mx = min($mw - 1, (int) floor(($x / $rw) * $mw));
                    $my = min($mh - 1, (int) floor(($y / $rh) * $mh));
                }
                $m = ord($mData[$my * $mw + $mx]) / 255.0;
                $a = ord($data[$off + 3]);
                $data[$off + 3] = chr((int) self::clamp(self::jsRound($a * $m), 0, 255));
            }
        }
        $raster['data'] = $data;
    }

    /**
     * @param  RawImage  $base
     * @param  RawImage  $layerRaster
     * @param  Layer  $layer
     */
    private static function paintLayer(array &$base, array $layerRaster, array $layer): void
    {
        $blend = $layer['blendMode'] ?? 'normal';
        $opacity = (float) ($layer['opacity'] ?? 1.0);
        $dx = self::jsRound((float) $layer['position']['x']);
        $dy = self::jsRound((float) $layer['position']['y']);

        $startX = max(0, $dx);
        $startY = max(0, $dy);
        $endX = min($base['width'], $dx + $layerRaster['width']);
        $endY = min($base['height'], $dy + $layerRaster['height']);

        $dst = $base['data'];
        $src = $layerRaster['data'];
        $bw = $base['width'];
        $lw = $layerRaster['width'];

        for ($y = $startY; $y < $endY; $y++) {
            for ($x = $startX; $x < $endX; $x++) {
                $sx = $x - $dx;
                $sy = $y - $dy;
                $dstOff = ($y * $bw + $x) * 4;
                $srcOff = ($sy * $lw + $sx) * 4;
                self::composePixel($blend, $opacity, $dst, $dstOff, $src, $srcOff);
            }
        }
        $base['data'] = $dst;
    }

    /**
     * @param  RawImage  $out
     * @param  Rgba  $color
     */
    private static function fillRect(array &$out, array $color, int $rx, int $ry, int $rw, int $rh): void
    {
        $x0 = max(0, $rx);
        $y0 = max(0, $ry);
        $x1 = min($out['width'], $rx + $rw);
        $y1 = min($out['height'], $ry + $rh);
        $w = $out['width'];
        $data = $out['data'];
        $r = chr($color['r']);
        $g = chr($color['g']);
        $b = chr($color['b']);
        $a = chr($color['a']);
        for ($y = $y0; $y < $y1; $y++) {
            for ($x = $x0; $x < $x1; $x++) {
                $off = ($y * $w + $x) * 4;
                $data[$off] = $r;
                $data[$off + 1] = $g;
                $data[$off + 2] = $b;
                $data[$off + 3] = $a;
            }
        }
        $out['data'] = $data;
    }

    /**
     * @param  RasterCodecLike  $raster
     * @return RawImage
     */
    private static function codecDecode(RasterCodec|array $raster, string $buffer): array
    {
        return $raster instanceof RasterCodec ? $raster->decode($buffer) : ($raster['decode'])($buffer);
    }

    /**
     * @param  RasterCodecLike  $raster
     * @param  RawImage  $raw
     */
    private static function codecEncode(RasterCodec|array $raster, array $raw, string $format, ?int $quality): string
    {
        return $raster instanceof RasterCodec ? $raster->encode($raw, $format, $quality) : ($raster['encode'])($raw, $format, $quality);
    }

    /**
     * @param  RasterCodecLike  $raster
     * @param  RawImage  $raw
     * @return RawImage
     */
    private static function codecResizeRaw(RasterCodec|array $raster, array $raw, int $width, int $height): array
    {
        return $raster instanceof RasterCodec ? $raster->resizeRaw($raw, $width, $height) : ($raster['resizeRaw'])($raw, $width, $height);
    }

    /**
     * @return array{error:string}|array{doc:LayeredImage,options:CompositeOptions}
     */
    private static function parseRequestBody(mixed $body): array
    {
        if (! is_array($body) || ($body !== [] && array_is_list($body))) {
            return ['error' => 'Request body must be a JSON object'];
        }
        $docRaw = $body['doc'] ?? $body['document'] ?? null;
        if (! is_array($docRaw) || ($docRaw !== [] && array_is_list($docRaw))) {
            return ['error' => 'Request body must contain `doc` (the layered-image document)'];
        }
        if (! isset($docRaw['layers']) || ! is_array($docRaw['layers']) || ! array_is_list($docRaw['layers'])) {
            return ['error' => 'doc.layers must be an array'];
        }
        $width = $docRaw['width'] ?? null;
        $height = $docRaw['height'] ?? null;
        if (! (is_int($width) || is_float($width)) || ! (is_int($height) || is_float($height))) {
            return ['error' => 'doc.width and doc.height must be numbers'];
        }
        $optionsRaw = is_array($body['options'] ?? null) && ! array_is_list($body['options']) ? $body['options'] : [];
        $format = $optionsRaw['format'] ?? null;
        if ($format !== null && $format !== 'png' && $format !== 'jpeg' && $format !== 'webp') {
            return ['error' => 'options.format must be one of: png, jpeg, webp'];
        }
        $background = $docRaw['background'] ?? null;
        if (! is_finite((float) $width) || ! is_finite((float) $height) || ($background !== null && ! is_string($background))) {
            return ['error' => 'doc has invalid dimensions or background'];
        }
        $layers = [];
        foreach ($docRaw['layers'] as $source) {
            $layer = self::readLayer($source);
            if ($layer === null) {
                return ['error' => 'doc.layers contains a malformed layer'];
            }
            $layers[] = $layer;
        }
        $quality = $optionsRaw['quality'] ?? null;
        $resize = $optionsRaw['resize'] ?? null;
        if (
            ($quality !== null && (! (is_int($quality) || is_float($quality)) || ! is_finite((float) $quality)))
            || ($resize !== null && ! self::isResize($resize))
        ) {
            return ['error' => 'options has an invalid quality or resize'];
        }

        $doc = [
            'width' => (int) $width,
            'height' => (int) $height,
            'layers' => $layers,
        ];
        if (is_string($background)) {
            $doc['background'] = $background;
        }
        /** @var CompositeOptions $options */
        $options = [];
        if (is_string($format)) {
            $options['format'] = $format;
        }
        if (is_int($quality) || is_float($quality)) {
            $options['quality'] = $quality;
        }
        if (is_array($resize)) {
            /** @var array{width?:int|float,height?:int|float} $resize */
            $options['resize'] = $resize;
        }

        return ['doc' => $doc, 'options' => $options];
    }

    private static function isFiniteNum(mixed $value): bool
    {
        return (is_int($value) || is_float($value)) && is_finite((float) $value);
    }

    private static function isResize(mixed $value): bool
    {
        if (! is_array($value) || ($value !== [] && array_is_list($value))) {
            return false;
        }
        if (array_key_exists('width', $value) && $value['width'] !== null && ! self::isFiniteNum($value['width'])) {
            return false;
        }
        if (array_key_exists('height', $value) && $value['height'] !== null && ! self::isFiniteNum($value['height'])) {
            return false;
        }

        return true;
    }

    private static function readBuffer(mixed $value): ?string
    {
        if (is_string($value)) {
            return $value;
        }
        if (
            ! is_array($value)
            || ($value['type'] ?? null) !== 'Buffer'
            || ! isset($value['data'])
            || ! is_array($value['data'])
            || ! array_is_list($value['data'])
        ) {
            return null;
        }
        $bytes = '';
        foreach ($value['data'] as $byte) {
            if (! is_int($byte) || $byte < 0 || $byte > 255) {
                return null;
            }
            $bytes .= chr($byte);
        }

        return $bytes;
    }

    private static function isGradient(mixed $value): bool
    {
        if (! is_array($value) || ($value !== [] && array_is_list($value))) {
            return false;
        }
        if (! isset($value['stops']) || ! is_array($value['stops']) || ! array_is_list($value['stops'])) {
            return false;
        }
        foreach ($value['stops'] as $stop) {
            if (! is_array($stop) || ! self::isFiniteNum($stop['offset'] ?? null) || ! is_string($stop['color'] ?? null)) {
                return false;
            }
        }
        if (($value['type'] ?? null) === 'linear') {
            return self::isFiniteNum($value['x0'] ?? null)
                && self::isFiniteNum($value['y0'] ?? null)
                && self::isFiniteNum($value['x1'] ?? null)
                && self::isFiniteNum($value['y1'] ?? null);
        }

        return ($value['type'] ?? null) === 'radial'
            && self::isFiniteNum($value['cx'] ?? null)
            && self::isFiniteNum($value['cy'] ?? null)
            && self::isFiniteNum($value['r'] ?? null);
    }

    /** @return Layer|null */
    private static function readLayer(mixed $value): ?array
    {
        if (! is_array($value) || ($value !== [] && array_is_list($value))) {
            return null;
        }
        $kind = $value['kind'] ?? null;
        $position = $value['position'] ?? null;
        $opacity = $value['opacity'] ?? null;
        $blendMode = $value['blendMode'] ?? null;
        $sourceMask = $value['mask'] ?? null;

        if (
            ! is_array($position)
            || ! self::isFiniteNum($position['x'] ?? null)
            || ! self::isFiniteNum($position['y'] ?? null)
            || (array_key_exists('width', $position) && $position['width'] !== null && ! self::isFiniteNum($position['width']))
            || (array_key_exists('height', $position) && $position['height'] !== null && ! self::isFiniteNum($position['height']))
            || ($opacity !== null && ! self::isFiniteNum($opacity))
        ) {
            return null;
        }
        if (
            $blendMode !== null
            && $blendMode !== 'normal'
            && $blendMode !== 'multiply'
            && $blendMode !== 'screen'
            && $blendMode !== 'overlay'
        ) {
            return null;
        }

        $mask = null;
        if ($sourceMask !== null) {
            if (! is_array($sourceMask) || ! self::isFiniteNum($sourceMask['width'] ?? null) || ! self::isFiniteNum($sourceMask['height'] ?? null)) {
                return null;
            }
            $data = self::readBuffer($sourceMask['data'] ?? null);
            if ($data === null) {
                return null;
            }
            $mask = [
                'data' => $data,
                'width' => (int) $sourceMask['width'],
                'height' => (int) $sourceMask['height'],
            ];
        }

        /** @var LayerPosition $pos */
        $pos = ['x' => $position['x'], 'y' => $position['y']];
        if (isset($position['width'])) {
            $pos['width'] = $position['width'];
        }
        if (isset($position['height'])) {
            $pos['height'] = $position['height'];
        }

        $base = ['position' => $pos];
        if (is_int($opacity) || is_float($opacity)) {
            $base['opacity'] = $opacity;
        }
        if (is_string($blendMode)) {
            $base['blendMode'] = $blendMode;
        }
        if ($mask !== null) {
            $base['mask'] = $mask;
        }

        if ($kind === 'fill' && is_string($value['color'] ?? null)) {
            return array_merge($base, ['kind' => 'fill', 'color' => $value['color']]);
        }
        if ($kind === 'gradient' && self::isGradient($value['gradient'] ?? null)) {
            /** @var Gradient $grad */
            $grad = $value['gradient'];

            return array_merge($base, ['kind' => 'gradient', 'gradient' => $grad]);
        }
        if ($kind === 'image') {
            $src = self::readBuffer($value['src'] ?? null);
            if ($src !== null) {
                return array_merge($base, ['kind' => 'image', 'src' => $src]);
            }
        }

        return null;
    }
}
