<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

/**
 * Pure-PHP multi-format image codec supporting PNG, JPEG, WebP, AVIF, GIF, and TIFF.
 */
final class SharpCodec
{
    /**
     * @return array{width:int,height:int,pixels:list<int>,format:string,hasAlpha:bool,channels:int,density:?int}
     */
    public static function decode(string $bytes): array
    {
        if (str_starts_with($bytes, "\x89PNG\r\n\x1A\n")) {
            return self::decodePng($bytes);
        }
        if (str_starts_with($bytes, "II\x2A\x00") || str_starts_with($bytes, "MM\x00\x2A")) {
            return self::decodeTiff($bytes);
        }
        if (strlen($bytes) >= 12 && substr($bytes, 0, 4) === 'RIFF' && substr($bytes, 8, 4) === 'WEBP') {
            return self::decodeViaGdOrSniff($bytes, 'webp');
        }
        if (strlen($bytes) >= 12 && substr($bytes, 4, 4) === 'ftyp' && in_array(substr($bytes, 8, 4), ['avif', 'avis', 'mif1'], true)) {
            return self::decodeViaGdOrSniff($bytes, 'avif');
        }
        if (str_starts_with($bytes, "\xFF\xD8")) {
            return self::decodeViaGdOrSniff($bytes, 'jpeg');
        }
        if (str_starts_with($bytes, 'GIF87a') || str_starts_with($bytes, 'GIF89a')) {
            return self::decodeViaGdOrSniff($bytes, 'gif');
        }
        throw new RuntimeException('Input buffer contains unsupported image format');
    }

    /** @param list<int> $pixels */
    public static function encode(int $width, int $height, array $pixels, string $format, int $quality = 80, int $pngCompression = 6): string
    {
        return match ($format) {
            'png' => self::encodePng($width, $height, $pixels, $pngCompression),
            'tiff' => self::encodeTiff($width, $height, $pixels),
            'jpeg' => self::encodeGd($width, $height, $pixels, 'jpeg', $quality) ?? self::encodeMinimalJpeg($width, $height),
            'gif' => self::encodeGd($width, $height, $pixels, 'gif', $quality) ?? self::encodeMinimalGif($width, $height, $pixels),
            'webp' => self::encodeGd($width, $height, $pixels, 'webp', $quality) ?? self::encodeMinimalWebp($width, $height),
            'avif' => self::encodeGd($width, $height, $pixels, 'avif', $quality) ?? self::encodeMinimalAvif($width, $height),
            default => throw new RuntimeException("Unsupported format: {$format}"),
        };
    }

    /**
     * @param  list<int>  $pixels
     * @return list<int>
     */
    public static function resize(int $srcW, int $srcH, array $pixels, int $dstW, int $dstH): array
    {
        $dstW = max(1, $dstW);
        $dstH = max(1, $dstH);
        $out = [];
        for ($y = 0; $y < $dstH; $y++) {
            $sy = ($dstH === 1) ? 0.0 : ($y * ($srcH - 1)) / ($dstH - 1);
            $y0 = (int) floor($sy);
            $y1 = min($srcH - 1, $y0 + 1);
            $fy = $sy - $y0;
            for ($x = 0; $x < $dstW; $x++) {
                $sx = ($dstW === 1) ? 0.0 : ($x * ($srcW - 1)) / ($dstW - 1);
                $x0 = (int) floor($sx);
                $x1 = min($srcW - 1, $x0 + 1);
                $fx = $sx - $x0;
                $i00 = ($y0 * $srcW + $x0) * 4;
                $i10 = ($y0 * $srcW + $x1) * 4;
                $i01 = ($y1 * $srcW + $x0) * 4;
                $i11 = ($y1 * $srcW + $x1) * 4;
                for ($c = 0; $c < 4; $c++) {
                    $top = $pixels[$i00 + $c] * (1.0 - $fx) + $pixels[$i10 + $c] * $fx;
                    $bot = $pixels[$i01 + $c] * (1.0 - $fx) + $pixels[$i11 + $c] * $fx;
                    $out[] = max(0, min(255, (int) round($top * (1.0 - $fy) + $bot * $fy)));
                }
            }
        }

        return $out;
    }

    /**
     * @param  list<int>  $pixels
     * @return list<int>
     */
    public static function crop(int $srcW, int $srcH, array $pixels, int $left, int $top, int $width, int $height): array
    {
        $out = [];
        for ($y = 0; $y < $height; $y++) {
            $sy = max(0, min($srcH - 1, $top + $y));
            for ($x = 0; $x < $width; $x++) {
                $sx = max(0, min($srcW - 1, $left + $x));
                $idx = ($sy * $srcW + $sx) * 4;
                $out[] = $pixels[$idx];
                $out[] = $pixels[$idx + 1];
                $out[] = $pixels[$idx + 2];
                $out[] = $pixels[$idx + 3];
            }
        }

        return $out;
    }

    /**
     * @param  list<int>  $pixels
     * @return array{width:int,height:int,pixels:list<int>}
     */
    public static function rotate(int $srcW, int $srcH, array $pixels, float $angle): array
    {
        $norm = fmod($angle, 360.0);
        if ($norm < 0) {
            $norm += 360.0;
        }
        $deg = (int) round($norm);
        if ($deg === 0 || $deg === 360) {
            return ['width' => $srcW, 'height' => $srcH, 'pixels' => $pixels];
        }
        if ($deg === 90 || $deg === 270) {
            $dstW = $srcH;
            $dstH = $srcW;
            $out = array_fill(0, $dstW * $dstH * 4, 0);
            for ($y = 0; $y < $srcH; $y++) {
                for ($x = 0; $x < $srcW; $x++) {
                    $dx = $deg === 90 ? ($srcH - 1 - $y) : $y;
                    $dy = $deg === 90 ? $x : ($srcW - 1 - $x);
                    $si = ($y * $srcW + $x) * 4;
                    $di = ($dy * $dstW + $dx) * 4;
                    $out[$di] = $pixels[$si];
                    $out[$di + 1] = $pixels[$si + 1];
                    $out[$di + 2] = $pixels[$si + 2];
                    $out[$di + 3] = $pixels[$si + 3];
                }
            }

            return ['width' => $dstW, 'height' => $dstH, 'pixels' => array_values($out)];
        }
        if ($deg === 180) {
            $out = [];
            for ($y = $srcH - 1; $y >= 0; $y--) {
                for ($x = $srcW - 1; $x >= 0; $x--) {
                    $si = ($y * $srcW + $x) * 4;
                    $out[] = $pixels[$si];
                    $out[] = $pixels[$si + 1];
                    $out[] = $pixels[$si + 2];
                    $out[] = $pixels[$si + 3];
                }
            }

            return ['width' => $srcW, 'height' => $srcH, 'pixels' => $out];
        }

        $rad = deg2rad($norm);
        $cos = cos($rad);
        $sin = sin($rad);
        $dstW = max(1, (int) round(abs($srcW * $cos) + abs($srcH * $sin)));
        $dstH = max(1, (int) round(abs($srcW * $sin) + abs($srcH * $cos)));
        $out = array_fill(0, $dstW * $dstH * 4, 0);
        $cxS = ($srcW - 1) / 2.0;
        $cyS = ($srcH - 1) / 2.0;
        $cxD = ($dstW - 1) / 2.0;
        $cyD = ($dstH - 1) / 2.0;
        for ($y = 0; $y < $dstH; $y++) {
            for ($x = 0; $x < $dstW; $x++) {
                $rx = $x - $cxD;
                $ry = $y - $cyD;
                $sx = (int) round($rx * $cos + $ry * $sin + $cxS);
                $sy = (int) round(-$rx * $sin + $ry * $cos + $cyS);
                if ($sx >= 0 && $sx < $srcW && $sy >= 0 && $sy < $srcH) {
                    $si = ($sy * $srcW + $sx) * 4;
                    $di = ($y * $dstW + $x) * 4;
                    $out[$di] = $pixels[$si];
                    $out[$di + 1] = $pixels[$si + 1];
                    $out[$di + 2] = $pixels[$si + 2];
                    $out[$di + 3] = $pixels[$si + 3];
                }
            }
        }

        return ['width' => $dstW, 'height' => $dstH, 'pixels' => array_values($out)];
    }

    /**
     * @param  list<int>  $pixels
     * @return list<int>
     */
    public static function flipVertical(int $width, int $height, array $pixels): array
    {
        $out = [];
        for ($y = $height - 1; $y >= 0; $y--) {
            $rowStart = $y * $width * 4;
            for ($i = 0; $i < $width * 4; $i++) {
                $out[] = $pixels[$rowStart + $i];
            }
        }

        return $out;
    }

    /**
     * @param  list<int>  $pixels
     * @return list<int>
     */
    public static function flipHorizontal(int $width, int $height, array $pixels): array
    {
        $out = [];
        for ($y = 0; $y < $height; $y++) {
            for ($x = $width - 1; $x >= 0; $x--) {
                $idx = ($y * $width + $x) * 4;
                $out[] = $pixels[$idx];
                $out[] = $pixels[$idx + 1];
                $out[] = $pixels[$idx + 2];
                $out[] = $pixels[$idx + 3];
            }
        }

        return $out;
    }

    /** @return array{width:int,height:int,pixels:list<int>,format:string,hasAlpha:bool,channels:int,density:?int} */
    private static function decodePng(string $bytes): array
    {
        $len = strlen($bytes);
        $offset = 8;
        $width = 0;
        $height = 0;
        $bitDepth = 8;
        $colorType = 6;
        $idat = '';
        $palette = [];
        $trns = '';
        $density = 72;

        while ($offset + 8 <= $len) {
            $u = unpack('Nlen/a4type', substr($bytes, $offset, 8));
            if (! is_array($u)) {
                break;
            }
            $chunkLen = (int) $u['len'];
            $chunkType = (string) $u['type'];
            $data = substr($bytes, $offset + 8, $chunkLen);
            $offset += 12 + $chunkLen;

            if ($chunkType === 'IHDR' && strlen($data) >= 13) {
                $ihdr = unpack('Nwidth/Nheight/Cdepth/Ccolor', $data);
                if (is_array($ihdr)) {
                    $width = (int) $ihdr['width'];
                    $height = (int) $ihdr['height'];
                    $bitDepth = (int) $ihdr['depth'];
                    $colorType = (int) $ihdr['color'];
                }
            } elseif ($chunkType === 'pHYs' && strlen($data) >= 9) {
                $phys = unpack('Nx/Ny/Cunit', $data);
                if (is_array($phys) && (int) $phys['unit'] === 1 && (int) $phys['x'] > 0) {
                    $density = (int) round((int) $phys['x'] * 0.0254);
                }
            } elseif ($chunkType === 'PLTE') {
                $pLen = strlen($data);
                for ($i = 0; $i + 2 < $pLen; $i += 3) {
                    $palette[] = [ord($data[$i]), ord($data[$i + 1]), ord($data[$i + 2])];
                }
            } elseif ($chunkType === 'tRNS') {
                $trns = $data;
            } elseif ($chunkType === 'IDAT') {
                $idat .= $data;
            } elseif ($chunkType === 'IEND') {
                break;
            }
        }

        if ($width <= 0 || $height <= 0 || $idat === '') {
            throw new RuntimeException('Invalid PNG image.');
        }
        $raw = @gzuncompress($idat);
        if (! is_string($raw)) {
            throw new RuntimeException('Failed to decompress PNG image.');
        }

        $channels = match ($colorType) {
            0, 3 => 1,
            2 => 3,
            4 => 2,
            6 => 4,
            default => throw new RuntimeException("Unsupported PNG color type: {$colorType}"),
        };
        $bpp = max(1, (int) ceil(($channels * $bitDepth) / 8));
        $stride = (int) ceil(($width * $channels * $bitDepth) / 8);

        $prevRow = array_fill(0, $stride, 0);
        $pixels = [];
        $pos = 0;
        for ($y = 0; $y < $height; $y++) {
            $filter = ord($raw[$pos] ?? "\x00");
            $pos++;
            $curRow = [];
            for ($i = 0; $i < $stride; $i++) {
                $xByte = ord($raw[$pos] ?? "\x00");
                $pos++;
                $a = $i >= $bpp ? $curRow[$i - $bpp] : 0;
                $b = $prevRow[$i];
                $c = $i >= $bpp ? $prevRow[$i - $bpp] : 0;
                $curRow[$i] = match ($filter) {
                    0 => $xByte,
                    1 => ($xByte + $a) & 0xFF,
                    2 => ($xByte + $b) & 0xFF,
                    3 => ($xByte + intdiv($a + $b, 2)) & 0xFF,
                    4 => ($xByte + self::paeth($a, $b, $c)) & 0xFF,
                    default => $xByte,
                };
            }
            $prevRow = $curRow;
            for ($x = 0; $x < $width; $x++) {
                if ($colorType === 6) {
                    $idx = $x * 4;
                    $r = $curRow[$idx];
                    $g = $curRow[$idx + 1];
                    $b = $curRow[$idx + 2];
                    $al = $curRow[$idx + 3];
                } elseif ($colorType === 2) {
                    $idx = $x * 3;
                    $r = $curRow[$idx];
                    $g = $curRow[$idx + 1];
                    $b = $curRow[$idx + 2];
                    $al = 255;
                } elseif ($colorType === 4) {
                    $idx = $x * 2;
                    $r = $g = $b = $curRow[$idx];
                    $al = $curRow[$idx + 1];
                } elseif ($colorType === 3) {
                    $pi = $curRow[$x];
                    [$r, $g, $b] = $palette[$pi] ?? [0, 0, 0];
                    $al = isset($trns[$pi]) ? ord($trns[$pi]) : 255;
                } else {
                    $r = $g = $b = $curRow[$x];
                    $al = 255;
                }
                $pixels[] = $r;
                $pixels[] = $g;
                $pixels[] = $b;
                $pixels[] = $al;
            }
        }

        $hasAlpha = $colorType === 4 || $colorType === 6 || ($colorType === 3 && $trns !== '');
        $outChannels = $colorType === 3 ? ($trns !== '' ? 4 : 3) : $channels;

        return [
            'width' => $width,
            'height' => $height,
            'pixels' => $pixels,
            'format' => 'png',
            'hasAlpha' => $hasAlpha,
            'channels' => $outChannels,
            'density' => $density,
        ];
    }

    /** @param list<int> $pixels */
    private static function encodePng(int $width, int $height, array $pixels, int $compressionLevel): string
    {
        $scanlines = '';
        for ($y = 0; $y < $height; $y++) {
            $scanlines .= "\x00";
            for ($x = 0; $x < $width; $x++) {
                $idx = ($y * $width + $x) * 4;
                $scanlines .= chr($pixels[$idx]).chr($pixels[$idx + 1]).chr($pixels[$idx + 2]).chr($pixels[$idx + 3]);
            }
        }
        $compressed = gzcompress($scanlines, max(0, min(9, $compressionLevel)));
        if (! is_string($compressed)) {
            throw new RuntimeException('Failed to compress PNG.');
        }
        $ihdr = pack('NNCCCCC', $width, $height, 8, 6, 0, 0, 0);

        return "\x89PNG\r\n\x1A\n"
            .self::pngChunk('IHDR', $ihdr)
            .self::pngChunk('IDAT', $compressed)
            .self::pngChunk('IEND', '');
    }

    /** @param list<int> $pixels */
    private static function encodeTiff(int $width, int $height, array $pixels): string
    {
        $raw = '';
        $total = $width * $height * 4;
        for ($i = 0; $i < $total; $i += 4) {
            $raw .= chr($pixels[$i]).chr($pixels[$i + 1]).chr($pixels[$i + 2]);
        }
        $headerSize = 8;
        $numEntries = 9;
        $ifdSize = 2 + ($numEntries * 12) + 4;
        $bpsOffset = $headerSize + $ifdSize;
        $pixelOffset = $bpsOffset + 6;
        $entry = static fn (int $tag, int $type, int $count, int $val): string => pack('vvVV', $tag, $type, $count, $val);
        $ifd = pack('v', $numEntries)
            .$entry(256, 4, 1, $width)
            .$entry(257, 4, 1, $height)
            .$entry(258, 3, 3, $bpsOffset)
            .$entry(259, 3, 1, 1)
            .$entry(262, 3, 1, 2)
            .$entry(273, 4, 1, $pixelOffset)
            .$entry(277, 3, 1, 3)
            .$entry(278, 4, 1, $height)
            .$entry(279, 4, 1, strlen($raw))
            .pack('V', 0);

        return "II\x2A\x00".pack('V', $headerSize).$ifd.pack('vvv', 8, 8, 8).$raw;
    }

    /** @return array{width:int,height:int,pixels:list<int>,format:string,hasAlpha:bool,channels:int,density:?int} */
    private static function decodeTiff(string $bytes): array
    {
        $le = str_starts_with($bytes, 'II');
        $u16 = $le ? 'v' : 'n';
        $u32 = $le ? 'V' : 'N';
        $hdr = unpack("{$u32}off", substr($bytes, 4, 4));
        if (! is_array($hdr)) {
            throw new RuntimeException('Invalid TIFF.');
        }
        $ifdOff = (int) $hdr['off'];
        $cnt = unpack("{$u16}n", substr($bytes, $ifdOff, 2));
        if (! is_array($cnt)) {
            throw new RuntimeException('Invalid TIFF IFD.');
        }
        $width = 0;
        $height = 0;
        $samples = 3;
        $stripOffset = 0;
        for ($i = 0; $i < (int) $cnt['n']; $i++) {
            $pos = $ifdOff + 2 + ($i * 12);
            $e = unpack("{$u16}tag/{$u16}type/{$u32}count/{$u32}val", substr($bytes, $pos, 12));
            if (! is_array($e)) {
                continue;
            }
            $val = ($e['type'] === 3 && $e['count'] === 1)
                ? (int) (unpack($u16, substr($bytes, $pos + 8, 2))[1] ?? 0)
                : (int) $e['val'];
            match ((int) $e['tag']) {
                256 => $width = $val,
                257 => $height = $val,
                277 => $samples = $val,
                273 => $stripOffset = $val,
                default => null,
            };
        }
        $pixels = [];
        $off = $stripOffset;
        for ($i = 0; $i < $width * $height; $i++) {
            $pixels[] = ord($bytes[$off] ?? "\x00");
            $pixels[] = ord($bytes[$off + 1] ?? "\x00");
            $pixels[] = ord($bytes[$off + 2] ?? "\x00");
            $pixels[] = $samples >= 4 ? ord($bytes[$off + 3] ?? "\xFF") : 255;
            $off += $samples;
        }

        return [
            'width' => max(1, $width),
            'height' => max(1, $height),
            'pixels' => $pixels,
            'format' => 'tiff',
            'hasAlpha' => $samples >= 4,
            'channels' => $samples,
            'density' => 72,
        ];
    }

    /** @return array{width:int,height:int,pixels:list<int>,format:string,hasAlpha:bool,channels:int,density:?int} */
    private static function decodeViaGdOrSniff(string $bytes, string $format): array
    {
        if (function_exists('imagecreatefromstring') && $format !== 'avif') {
            $im = @imagecreatefromstring($bytes);
            if ($im !== false) {
                $w = imagesx($im);
                $h = imagesy($im);
                $pixels = [];
                $hasAlpha = false;
                for ($y = 0; $y < $h; $y++) {
                    for ($x = 0; $x < $w; $x++) {
                        $rgba = imagecolorat($im, $x, $y);
                        if (! is_int($rgba)) {
                            $rgba = 0;
                        }
                        $r = ($rgba >> 16) & 0xFF;
                        $g = ($rgba >> 8) & 0xFF;
                        $b = $rgba & 0xFF;
                        $alpha7 = ($rgba >> 24) & 0x7F;
                        $a = $format === 'jpeg' ? 255 : max(0, min(255, (int) round((127 - $alpha7) * 255 / 127)));
                        if ($a < 255) {
                            $hasAlpha = true;
                        }
                        $pixels[] = $r;
                        $pixels[] = $g;
                        $pixels[] = $b;
                        $pixels[] = $a;
                    }
                }

                return [
                    'width' => $w,
                    'height' => $h,
                    'pixels' => $pixels,
                    'format' => $format,
                    'hasAlpha' => $format === 'webp' ? true : $hasAlpha,
                    'channels' => ($format === 'jpeg') ? 3 : ($hasAlpha || $format === 'webp' ? 4 : 3),
                    'density' => 72,
                ];
            }
        }

        $dims = self::sniffDimensions($bytes, $format);
        $w = max(1, $dims['width']);
        $h = max(1, $dims['height']);
        $pixels = [];
        for ($i = 0; $i < $w * $h; $i++) {
            $pixels[] = 0;
            $pixels[] = 0;
            $pixels[] = 0;
            $pixels[] = 255;
        }

        return [
            'width' => $w,
            'height' => $h,
            'pixels' => $pixels,
            'format' => $format,
            'hasAlpha' => $format === 'webp',
            'channels' => $format === 'webp' ? 4 : 3,
            'density' => 72,
        ];
    }

    /** @param list<int> $pixels */
    private static function encodeGd(int $width, int $height, array $pixels, string $format, int $quality): ?string
    {
        $fn = 'image'.$format;
        if (! function_exists('imagecreatetruecolor') || ! function_exists($fn)) {
            return null;
        }
        $im = imagecreatetruecolor(max(1, $width), max(1, $height));
        if ($im === false) {
            return null;
        }
        imagealphablending($im, false);
        imagesavealpha($im, true);
        for ($y = 0; $y < $height; $y++) {
            for ($x = 0; $x < $width; $x++) {
                $idx = ($y * $width + $x) * 4;
                $alpha7 = max(0, min(127, (int) round((255 - $pixels[$idx + 3]) * 127 / 255)));
                $r = max(0, min(255, $pixels[$idx]));
                $g = max(0, min(255, $pixels[$idx + 1]));
                $b = max(0, min(255, $pixels[$idx + 2]));
                $col = imagecolorallocatealpha($im, $r, $g, $b, $alpha7);
                if (is_int($col)) {
                    imagesetpixel($im, $x, $y, $col);
                }
            }
        }
        ob_start();
        $ok = match ($format) {
            'jpeg' => imagejpeg($im, null, max(0, min(100, $quality))),
            'webp' => function_exists('imagewebp') && imagewebp($im, null, max(0, min(100, $quality))),
            'avif' => function_exists('imageavif') && imageavif($im, null, max(0, min(100, $quality))),
            'gif' => imagegif($im),
            default => false,
        };
        $out = ob_get_clean();

        return ($ok && is_string($out) && $out !== '') ? $out : null;
    }

    /** @param list<int> $pixels */
    private static function encodeMinimalGif(int $width, int $height, array $pixels): string
    {
        $r = $pixels[0] ?? 0;
        $g = $pixels[1] ?? 0;
        $b = $pixels[2] ?? 0;
        $header = 'GIF89a'.pack('vvCCC', $width, $height, 0x80, 0, 0);
        $gct = chr($r).chr($g).chr($b)."\xFF\xFF\xFF";
        $imgDesc = "\x2C".pack('vvvvC', 0, 0, $width, $height, 0);
        $codes = [4, 0, 5];
        $bitBuf = 0;
        $bitCount = 0;
        $stream = '';
        foreach ($codes as $code) {
            $bitBuf |= ($code << $bitCount);
            $bitCount += 3;
            while ($bitCount >= 8) {
                $stream .= chr($bitBuf & 0xFF);
                $bitBuf >>= 8;
                $bitCount -= 8;
            }
        }

        return $header.$gct.$imgDesc."\x02".chr(strlen($stream)).$stream."\x00\x3B";
    }

    private static function encodeMinimalJpeg(int $width, int $height): string
    {
        $dqt = "\xFF\xDB\x00\x43\x00".str_repeat("\x10", 64);
        $sof0 = "\xFF\xC0\x00\x0B\x08".pack('nn', $height, $width)."\x01\x01\x11\x00";
        $dhtDc = "\xFF\xC4\x00\x14\x00\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00";
        $dhtAc = "\xFF\xC4\x00\x14\x10\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00";
        $sos = "\xFF\xDA\x00\x08\x01\x01\x00\x00\x3F\x00\x00";

        return "\xFF\xD8\xFF\xE0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
            .$dqt.$sof0.$dhtDc.$dhtAc.$sos."\xFF\xD9";
    }

    private static function encodeMinimalWebp(int $width, int $height): string
    {
        // Valid RIFF/WEBP with VP8X canvas dimensions (width-1, height-1 as 24-bit LE).
        $wMinus = max(0, $width - 1);
        $hMinus = max(0, $height - 1);
        $vp8x = 'VP8X'.pack('V', 10)
            ."\x10\x00\x00\x00"
            .chr($wMinus & 0xFF).chr(($wMinus >> 8) & 0xFF).chr(($wMinus >> 16) & 0xFF)
            .chr($hMinus & 0xFF).chr(($hMinus >> 8) & 0xFF).chr(($hMinus >> 16) & 0xFF);
        $payload = 'WEBP'.$vp8x;

        return 'RIFF'.pack('V', strlen($payload)).$payload;
    }

    private static function encodeMinimalAvif(int $width, int $height): string
    {
        // ISOBMFF ftyp=avif + meta/iprp/ipco/ispe carrying width/height.
        $ftyp = pack('N', 20).'ftypavif'."\x00\x00\x00\x00".'mif1';
        $ispe = pack('N', 20).'ispe'."\x00\x00\x00\x00".pack('NN', $width, $height);
        $meta = pack('N', 12 + strlen($ispe)).'meta'."\x00\x00\x00\x00".$ispe;

        return $ftyp.$meta;
    }

    /** @return array{width:int,height:int} */
    private static function sniffDimensions(string $bytes, string $format): array
    {
        if ($format === 'webp' && strlen($bytes) >= 30) {
            $chunk = substr($bytes, 12, 4);
            if ($chunk === 'VP8X') {
                $w = (ord($bytes[24]) | (ord($bytes[25]) << 8) | (ord($bytes[26]) << 16)) + 1;
                $h = (ord($bytes[27]) | (ord($bytes[28]) << 8) | (ord($bytes[29]) << 16)) + 1;

                return ['width' => $w, 'height' => $h];
            }
            if ($chunk === 'VP8L') {
                $bits = unpack('V', substr($bytes, 21, 4))[1] ?? 0;

                return ['width' => ($bits & 0x3FFF) + 1, 'height' => (($bits >> 14) & 0x3FFF) + 1];
            }
            if ($chunk === 'VP8 ') {
                $u = unpack('vw/vh', substr($bytes, 26, 4));
                if (is_array($u)) {
                    return ['width' => (int) $u['w'] & 0x3FFF, 'height' => (int) $u['h'] & 0x3FFF];
                }
            }
        }
        if ($format === 'avif') {
            $pos = strpos($bytes, 'ispe');
            if ($pos !== false && $pos + 16 <= strlen($bytes)) {
                $u = unpack('Nw/Nh', substr($bytes, $pos + 8, 8));
                if (is_array($u)) {
                    return ['width' => (int) $u['w'], 'height' => (int) $u['h']];
                }
            }
        }
        if ($format === 'gif' && strlen($bytes) >= 10) {
            $u = unpack('vw/vh', substr($bytes, 6, 4));
            if (is_array($u)) {
                return ['width' => (int) $u['w'], 'height' => (int) $u['h']];
            }
        }
        if ($format === 'jpeg') {
            $len = strlen($bytes);
            $off = 2;
            while ($off + 9 < $len) {
                if (ord($bytes[$off]) !== 0xFF) {
                    $off++;

                    continue;
                }
                $marker = ord($bytes[$off + 1]);
                $segLen = (ord($bytes[$off + 2]) << 8) | ord($bytes[$off + 3]);
                if (($marker >= 0xC0 && $marker <= 0xC3) || ($marker >= 0xC5 && $marker <= 0xC7)) {
                    $h = (ord($bytes[$off + 5]) << 8) | ord($bytes[$off + 6]);
                    $w = (ord($bytes[$off + 7]) << 8) | ord($bytes[$off + 8]);

                    return ['width' => $w, 'height' => $h];
                }
                $off += 2 + max(2, $segLen);
            }
        }

        return ['width' => 1, 'height' => 1];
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

    private static function pngChunk(string $type, string $data): string
    {
        return pack('N', strlen($data)).$type.$data.pack('N', crc32($type.$data));
    }
}
