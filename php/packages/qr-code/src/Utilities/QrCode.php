<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use RuntimeException;
use Throwable;

/**
 * Server-side QR code generator producing SVG, pure-PHP PNG, dataUrl, and HTTP handler.
 *
 * @phpstan-type QrMatrix array{moduleCount:int,margin:int,isDark:Closure(int,int):bool}
 * @phpstan-type RenderOptions array{size:int|float,fgColor:string,bgColor:string}
 * @phpstan-type GenerateQrCodeOptions array{
 *   format?:string,
 *   size?:int|float,
 *   errorCorrection?:string,
 *   margin?:int|float,
 *   fgColor?:string,
 *   bgColor?:string
 * }
 * @phpstan-type QrCodeRequest array{
 *   params?:array{value?:string},
 *   query?:array<string,string|list<string>|null>
 * }
 * @phpstan-type QrCodeResponse array{
 *   setHeader:callable(string,string):void,
 *   setStatus:callable(int):void,
 *   sendBuffer:callable(string):void,
 *   sendText:callable(string):void,
 *   sendJson:callable(mixed):void
 * }
 * @phpstan-type CreateQrCodeHandlerOptions array{
 *   validate?:callable(string):void,
 *   maxSize?:int|float,
 *   defaultSize?:int|float,
 *   defaultFormat?:string
 * }
 */
final class QrCode
{
    public const string SVG_CONTENT_TYPE = 'image/svg+xml';

    public const string PNG_CONTENT_TYPE = 'image/png';

    /** @return QrMatrix */
    public static function buildMatrix(string $value, string $errorCorrection = 'M', int|float $margin = 2): array
    {
        if ($value === '') {
            throw new RuntimeException('value must be a non-empty string');
        }
        if ($margin < 0 || ! is_finite((float) $margin)) {
            throw new RuntimeException('margin must be a non-negative finite number');
        }

        $encoded = QrEncoder::encode($value, $errorCorrection);
        $modules = $encoded['modules'];
        $moduleCount = $encoded['moduleCount'];

        return [
            'moduleCount' => $moduleCount,
            'margin' => (int) $margin,
            'isDark' => static function (int $row, int $col) use ($modules, $moduleCount): bool {
                if ($row < 0 || $row >= $moduleCount || $col < 0 || $col >= $moduleCount) {
                    throw new RuntimeException("{$row},{$col}");
                }

                return $modules[$row][$col];
            },
        ];
    }

    /** @param QrMatrix $matrix */
    public static function buildSvgPath(array $matrix): string
    {
        $moduleCount = $matrix['moduleCount'];
        $margin = $matrix['margin'];
        $isDark = $matrix['isDark'];
        $segments = [];
        for ($row = 0; $row < $moduleCount; $row++) {
            $col = 0;
            while ($col < $moduleCount) {
                if ($isDark($row, $col)) {
                    $runStart = $col;
                    while ($col < $moduleCount && $isDark($row, $col)) {
                        $col++;
                    }
                    $runLen = $col - $runStart;
                    $x = $runStart + $margin;
                    $y = $row + $margin;
                    $segments[] = "M{$x} {$y}h{$runLen}v1h-{$runLen}z";
                } else {
                    $col++;
                }
            }
        }

        return implode('', $segments);
    }

    /**
     * @param  QrMatrix  $matrix
     * @param  RenderOptions  $options
     */
    public static function renderSvg(array $matrix, array $options): string
    {
        $size = $options['size'];
        $fgColor = $options['fgColor'];
        $bgColor = $options['bgColor'];
        $totalModules = $matrix['moduleCount'] + $matrix['margin'] * 2;
        $path = self::buildSvgPath($matrix);

        return '<svg xmlns="http://www.w3.org/2000/svg" width="'.$size.'" height="'.$size.'"'
            .' viewBox="0 0 '.$totalModules.' '.$totalModules.'" shape-rendering="crispEdges">'
            .'<rect x="0" y="0" width="'.$totalModules.'" height="'.$totalModules.'" fill="'.self::escapeAttr($bgColor).'"/>'
            .'<path d="'.$path.'" fill="'.self::escapeAttr($fgColor).'"/>'
            .'</svg>';
    }

    /**
     * @param  QrMatrix  $matrix
     * @param  RenderOptions  $options
     */
    public static function renderPng(array $matrix, array $options): string
    {
        $size = (float) $options['size'];
        if ($size <= 0 || ! is_finite($size)) {
            throw new RuntimeException('size must be a positive finite number');
        }
        $moduleCount = $matrix['moduleCount'];
        $margin = $matrix['margin'];
        $isDark = $matrix['isDark'];
        $totalModules = $moduleCount + $margin * 2;
        $moduleSize = max(1, (int) floor($size / $totalModules));
        $drawnSize = $moduleSize * $totalModules;
        $finalSize = max((int) $size, $drawnSize);
        $padding = intdiv($finalSize - $drawnSize, 2);

        $fg = self::parseColor($options['fgColor']);
        $bg = self::parseColor($options['bgColor']);

        $bgPixel = chr($bg[0]).chr($bg[1]).chr($bg[2]);
        $fgPixel = chr($fg[0]).chr($fg[1]).chr($fg[2]);
        $bgRow = str_repeat($bgPixel, $finalSize);
        $rows = array_fill(0, $finalSize, $bgRow);

        $fgRun = str_repeat($fgPixel, $moduleSize);
        for ($row = 0; $row < $moduleCount; $row++) {
            for ($col = 0; $col < $moduleCount; $col++) {
                if (! $isDark($row, $col)) {
                    continue;
                }
                $xStart = ($padding + ($col + $margin) * $moduleSize) * 3;
                $yStart = $padding + ($row + $margin) * $moduleSize;
                for ($dy = 0; $dy < $moduleSize; $dy++) {
                    $rows[$yStart + $dy] = substr_replace($rows[$yStart + $dy], $fgRun, $xStart, $moduleSize * 3);
                }
            }
        }

        $filtered = '';
        for ($y = 0; $y < $finalSize; $y++) {
            $filtered .= "\x00".$rows[$y];
        }
        $idatData = gzcompress($filtered);
        if (! is_string($idatData)) {
            throw new RuntimeException('Failed to compress PNG image data');
        }

        $ihdr = pack('NNCCCCC', $finalSize, $finalSize, 8, 2, 0, 0, 0);

        return "\x89PNG\r\n\x1A\n"
            .self::encodePngChunk('IHDR', $ihdr)
            .self::encodePngChunk('IDAT', $idatData)
            .self::encodePngChunk('IEND', '');
    }

    /** @return array{0:int,1:int,2:int} */
    public static function parseColor(string $input): array
    {
        if (preg_match('/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i', trim($input), $match) !== 1) {
            throw new RuntimeException(
                "Unsupported color: {$input}. Use 3- or 6-digit hex (e.g. \"#000\" or \"#ff0000\")."
            );
        }
        $hex = $match[1];
        if (strlen($hex) === 3) {
            $hex = $hex[0].$hex[0].$hex[1].$hex[1].$hex[2].$hex[2];
        }

        return [
            (int) hexdec(substr($hex, 0, 2)),
            (int) hexdec(substr($hex, 2, 2)),
            (int) hexdec(substr($hex, 4, 2)),
        ];
    }

    /** @param GenerateQrCodeOptions $options */
    public static function generateQrCode(string $value, array $options = []): string
    {
        $format = $options['format'] ?? 'svg';
        $size = $options['size'] ?? 200;
        $errorCorrection = $options['errorCorrection'] ?? 'M';
        $margin = $options['margin'] ?? 2;
        $fgColor = $options['fgColor'] ?? '#000';
        $bgColor = $options['bgColor'] ?? '#fff';

        $matrix = self::buildMatrix($value, $errorCorrection, $margin);

        if ($format === 'svg') {
            return self::renderSvg($matrix, ['size' => $size, 'fgColor' => $fgColor, 'bgColor' => $bgColor]);
        }
        if ($format === 'png') {
            return self::renderPng($matrix, ['size' => $size, 'fgColor' => $fgColor, 'bgColor' => $bgColor]);
        }
        if ($format === 'dataUrl') {
            $svg = self::renderSvg($matrix, ['size' => $size, 'fgColor' => $fgColor, 'bgColor' => $bgColor]);

            return 'data:image/svg+xml;base64,'.base64_encode($svg);
        }

        throw new RuntimeException("Unsupported format: {$format}. Expected 'svg' | 'png' | 'dataUrl'.");
    }

    /**
     * @param  CreateQrCodeHandlerOptions  $handlerOptions
     * @return Closure(QrCodeRequest, QrCodeResponse): void
     */
    public static function createQrCodeHandler(array $handlerOptions = []): Closure
    {
        $maxSize = (float) ($handlerOptions['maxSize'] ?? 1024);
        $defaultSize = (float) ($handlerOptions['defaultSize'] ?? 200);
        $defaultFormat = $handlerOptions['defaultFormat'] ?? 'png';
        $validate = $handlerOptions['validate'] ?? null;

        return static function (array $req, array $res) use ($maxSize, $defaultSize, $defaultFormat, $validate): void {
            $rawVal = $req['params']['value'] ?? null;
            $value = self::decodeRouteValue($rawVal);
            if ($value === null || $value === '') {
                $res['setStatus'](400);
                $res['sendJson'](['error' => 'Missing path parameter `:value`.']);

                return;
            }

            if ($validate !== null) {
                try {
                    $validate($value);
                } catch (Throwable $err) {
                    $res['setStatus'](400);
                    $res['sendJson'](['error' => $err->getMessage()]);

                    return;
                }
            }

            $parsed = self::parseQuery($req['query'] ?? [], $defaultFormat, $defaultSize, $maxSize);
            if (isset($parsed['error'])) {
                $res['setStatus'](400);
                $res['sendJson'](['error' => $parsed['error']]);

                return;
            }

            $opts = $parsed['options'];
            $output = self::generateQrCode($value, $opts);

            if ($opts['format'] === 'png') {
                $res['setHeader']('Content-Type', self::PNG_CONTENT_TYPE);
                $res['setHeader']('Content-Length', (string) strlen($output));
                $res['setStatus'](200);
                $res['sendBuffer']($output);

                return;
            }

            $contentType = $opts['format'] === 'dataUrl' ? 'text/plain; charset=utf-8' : self::SVG_CONTENT_TYPE;
            $res['setHeader']('Content-Type', $contentType);
            $res['setStatus'](200);
            $res['sendText']($output);
        };
    }

    private static function decodeRouteValue(?string $raw): ?string
    {
        if ($raw === null || $raw === '') {
            return null;
        }
        // Only decode valid %XX sequences, mirroring decodeURIComponent with fallback to raw on malformed %.
        if (preg_match('/%(?![0-9A-Fa-f]{2})/', $raw) === 1) {
            return $raw;
        }
        $decoded = rawurldecode($raw);
        if (! mb_check_encoding($decoded, 'UTF-8')) {
            return $raw;
        }

        return $decoded;
    }

    /**
     * @param  array<string,string|list<string>|null>  $query
     * @return array{error:string}|array{options:array{format:string,size:int|float,errorCorrection?:string,margin?:int|float,fgColor?:string,bgColor?:string}}
     */
    private static function parseQuery(array $query, string $defaultFormat, float $defaultSize, float $maxSize): array
    {
        $formatRaw = self::firstString($query['format'] ?? null) ?? $defaultFormat;
        if ($formatRaw !== 'svg' && $formatRaw !== 'png' && $formatRaw !== 'dataUrl') {
            return ['error' => "format must be one of: svg, png, dataUrl (got \"{$formatRaw}\")"];
        }

        $sizeRaw = self::firstString($query['size'] ?? null);
        $size = $defaultSize;
        if ($sizeRaw !== null) {
            if (! is_numeric($sizeRaw)) {
                return ['error' => 'size must be a positive number'];
            }
            $parsed = (float) $sizeRaw;
            if (! is_finite($parsed) || $parsed <= 0) {
                return ['error' => 'size must be a positive number'];
            }
            if ($parsed > $maxSize) {
                $maxStr = floor($maxSize) === $maxSize ? (string) (int) $maxSize : (string) $maxSize;

                return ['error' => "size must be ≤ {$maxStr}"];
            }
            $size = floor($parsed) === $parsed ? (int) $parsed : $parsed;
        }

        $options = [
            'format' => $formatRaw,
            'size' => $size,
        ];

        $ecRaw = self::firstString($query['errorCorrection'] ?? null);
        if ($ecRaw !== null) {
            if ($ecRaw !== 'L' && $ecRaw !== 'M' && $ecRaw !== 'Q' && $ecRaw !== 'H') {
                return ['error' => 'errorCorrection must be one of: L, M, Q, H'];
            }
            $options['errorCorrection'] = $ecRaw;
        }

        $marginRaw = self::firstString($query['margin'] ?? null);
        if ($marginRaw !== null) {
            if (! is_numeric($marginRaw)) {
                return ['error' => 'margin must be a non-negative number'];
            }
            $parsed = (float) $marginRaw;
            if (! is_finite($parsed) || $parsed < 0) {
                return ['error' => 'margin must be a non-negative number'];
            }
            $options['margin'] = floor($parsed) === $parsed ? (int) $parsed : $parsed;
        }

        $fg = self::firstString($query['fgColor'] ?? null);
        if ($fg !== null) {
            $options['fgColor'] = $fg;
        }
        $bg = self::firstString($query['bgColor'] ?? null);
        if ($bg !== null) {
            $options['bgColor'] = $bg;
        }

        return ['options' => $options];
    }

    /** @param string|list<string>|null $value */
    private static function firstString(string|array|null $value): ?string
    {
        if (is_array($value)) {
            return $value[0] ?? null;
        }

        return $value;
    }

    private static function escapeAttr(string $value): string
    {
        return strtr($value, [
            '&' => '&amp;',
            '"' => '&quot;',
            '<' => '&lt;',
            '>' => '&gt;',
        ]);
    }

    private static function encodePngChunk(string $type, string $data): string
    {
        return pack('N', strlen($data)).$type.$data.pack('N', crc32($type.$data));
    }
}
