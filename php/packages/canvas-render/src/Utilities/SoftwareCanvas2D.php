<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use RuntimeException;

/**
 * Pure-PHP 2D software canvas rasterizer + PNG encoder (uses ext-zlib, zero GD dependency).
 *
 * Implements the minimal HTML5 2D context surface used by {@see CanvasRender::renderPng()}.
 */
final class SoftwareCanvas2D
{
    public string $fillStyle = '#000000';

    public string $strokeStyle = '#000000';

    public float $lineWidth = 1.0;

    public float $globalAlpha = 1.0;

    public string $font = '16px sans-serif';

    public string $textAlign = 'left';

    public string $textBaseline = 'alphabetic';

    /** @var array{0:float,1:float,2:float,3:float,4:float,5:float} 2D affine matrix [a, b, c, d, e, f] */
    private array $matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

    /** @var list<array{matrix:array{0:float,1:float,2:float,3:float,4:float,5:float},fillStyle:string,strokeStyle:string,lineWidth:float,globalAlpha:float,font:string,textAlign:string,textBaseline:string}> */
    private array $stack = [];

    /** @var list<list<array{0:float,1:float}>> */
    private array $subpaths = [];

    /** @var list<array{0:float,1:float}> */
    private array $currentSubpath = [];

    private string $pixels;

    public function __construct(
        private readonly int $width,
        private readonly int $height,
    ) {
        $this->pixels = str_repeat("\x00", $width * $height * 4);
    }

    public function save(): void
    {
        $this->stack[] = [
            'matrix' => $this->matrix,
            'fillStyle' => $this->fillStyle,
            'strokeStyle' => $this->strokeStyle,
            'lineWidth' => $this->lineWidth,
            'globalAlpha' => $this->globalAlpha,
            'font' => $this->font,
            'textAlign' => $this->textAlign,
            'textBaseline' => $this->textBaseline,
        ];
    }

    public function restore(): void
    {
        $state = array_pop($this->stack);
        if ($state === null) {
            return;
        }
        $this->matrix = $state['matrix'];
        $this->fillStyle = $state['fillStyle'];
        $this->strokeStyle = $state['strokeStyle'];
        $this->lineWidth = $state['lineWidth'];
        $this->globalAlpha = $state['globalAlpha'];
        $this->font = $state['font'];
        $this->textAlign = $state['textAlign'];
        $this->textBaseline = $state['textBaseline'];
    }

    public function translate(float $x, float $y): void
    {
        [$a, $b, $c, $d, $e, $f] = $this->matrix;
        $this->matrix = [$a, $b, $c, $d, $e + $a * $x + $c * $y, $f + $b * $x + $d * $y];
    }

    public function rotate(float $angle): void
    {
        $cos = cos($angle);
        $sin = sin($angle);
        [$a, $b, $c, $d, $e, $f] = $this->matrix;
        $this->matrix = [
            $a * $cos + $c * $sin,
            $b * $cos + $d * $sin,
            -$a * $sin + $c * $cos,
            -$b * $sin + $d * $cos,
            $e,
            $f,
        ];
    }

    public function scale(float $x, float $y): void
    {
        [$a, $b, $c, $d, $e, $f] = $this->matrix;
        $this->matrix = [$a * $x, $b * $x, $c * $y, $d * $y, $e, $f];
    }

    public function beginPath(): void
    {
        $this->subpaths = [];
        $this->currentSubpath = [];
    }

    public function closePath(): void
    {
        if (count($this->currentSubpath) >= 2) {
            $this->currentSubpath[] = $this->currentSubpath[0];
        }
        if ($this->currentSubpath !== []) {
            $this->subpaths[] = $this->currentSubpath;
            $this->currentSubpath = [];
        }
    }

    public function rect(float $x, float $y, float $w, float $h): void
    {
        $this->moveTo($x, $y);
        $this->lineTo($x + $w, $y);
        $this->lineTo($x + $w, $y + $h);
        $this->lineTo($x, $y + $h);
        $this->closePath();
    }

    public function moveTo(float $x, float $y): void
    {
        if ($this->currentSubpath !== []) {
            $this->subpaths[] = $this->currentSubpath;
        }
        $this->currentSubpath = [$this->transformPoint($x, $y)];
    }

    public function lineTo(float $x, float $y): void
    {
        $pt = $this->transformPoint($x, $y);
        if ($this->currentSubpath === []) {
            $this->currentSubpath = [$pt];
        } else {
            $this->currentSubpath[] = $pt;
        }
    }

    public function ellipse(
        float $cx,
        float $cy,
        float $rx,
        float $ry,
        float $rotation,
        float $start,
        float $end,
    ): void {
        $steps = max(16, (int) ceil(max(abs($rx), abs($ry)) * 2.0));
        $steps = min(128, $steps);
        $cosR = cos($rotation);
        $sinR = sin($rotation);
        for ($i = 0; $i <= $steps; $i++) {
            $t = $start + ($end - $start) * ($i / $steps);
            $lx = $rx * cos($t);
            $ly = $ry * sin($t);
            $px = $cx + $lx * $cosR - $ly * $sinR;
            $py = $cy + $lx * $sinR + $ly * $cosR;
            if ($i === 0) {
                $this->moveTo($px, $py);
            } else {
                $this->lineTo($px, $py);
            }
        }
        $this->closePath();
    }

    public function fill(): void
    {
        $rgba = self::parseColor($this->fillStyle);
        $paths = $this->allSubpaths();
        foreach ($paths as $poly) {
            if (count($poly) < 3) {
                continue;
            }
            $this->fillPolygon($poly, $rgba);
        }
    }

    public function stroke(): void
    {
        $rgba = self::parseColor($this->strokeStyle);
        $radius = max(0.5, $this->lineWidth / 2.0);
        foreach ($this->allSubpaths() as $poly) {
            $cnt = count($poly);
            for ($i = 0; $i < $cnt - 1; $i++) {
                $this->drawSegment($poly[$i][0], $poly[$i][1], $poly[$i + 1][0], $poly[$i + 1][1], $radius, $rgba);
            }
        }
    }

    public function fillRect(float $x, float $y, float $w, float $h): void
    {
        $this->beginPath();
        $this->rect($x, $y, $w, $h);
        $this->fill();
    }

    public function fillText(string $text, float $x, float $y): void
    {
        $rgba = self::parseColor($this->fillStyle);
        $this->paintTextPlaceholder($text, $x, $y, $rgba);
    }

    public function strokeText(string $text, float $x, float $y): void
    {
        $rgba = self::parseColor($this->strokeStyle);
        $this->paintTextPlaceholder($text, $x, $y, $rgba);
    }

    public function drawImage(mixed $image, float $x, float $y, float $w, float $h): void
    {
        if (is_string($image) && str_starts_with($image, 'data:')) {
            $comma = strpos($image, ',');
            if ($comma !== false) {
                $decoded = base64_decode(substr($image, $comma + 1), true);
                if (is_string($decoded)) {
                    $image = $decoded;
                }
            }
        }
        if (! is_string($image) || ! str_starts_with($image, "\x89PNG\r\n\x1A\n")) {
            return;
        }
        $src = self::decodePng($image);
        if ($src === null) {
            return;
        }
        $p0 = $this->transformPoint($x, $y);
        $p1 = $this->transformPoint($x + $w, $y + $h);
        $x0 = max(0, (int) floor(min($p0[0], $p1[0])));
        $y0 = max(0, (int) floor(min($p0[1], $p1[1])));
        $x1 = min($this->width, (int) ceil(max($p0[0], $p1[0])));
        $y1 = min($this->height, (int) ceil(max($p0[1], $p1[1])));
        $dw = max(1, $x1 - $x0);
        $dh = max(1, $y1 - $y0);
        for ($py = $y0; $py < $y1; $py++) {
            $sy = min($src['height'] - 1, (int) floor((($py - $y0) / $dh) * $src['height']));
            for ($px = $x0; $px < $x1; $px++) {
                $sx = min($src['width'] - 1, (int) floor((($px - $x0) / $dw) * $src['width']));
                $off = ($sy * $src['width'] + $sx) * 4;
                $this->blendPixel($px, $py, [
                    ord($src['data'][$off]),
                    ord($src['data'][$off + 1]),
                    ord($src['data'][$off + 2]),
                    ord($src['data'][$off + 3]),
                ]);
            }
        }
    }

    public function toPngBuffer(): string
    {
        $stride = $this->width * 4;
        $scanlines = '';
        for ($y = 0; $y < $this->height; $y++) {
            $scanlines .= "\x00".substr($this->pixels, $y * $stride, $stride);
        }
        $idat = gzcompress($scanlines);
        if (! is_string($idat)) {
            throw new RuntimeException('Failed to compress PNG buffer');
        }
        $ihdr = pack('NNCCCCC', $this->width, $this->height, 8, 6, 0, 0, 0);
        $chunk = static fn (string $type, string $body): string => pack('N', strlen($body)).$type.$body.pack('N', crc32($type.$body));

        return "\x89PNG\r\n\x1A\n".$chunk('IHDR', $ihdr).$chunk('IDAT', $idat).$chunk('IEND', '');
    }

    /** @return array{0:float,1:float} */
    private function transformPoint(float $x, float $y): array
    {
        [$a, $b, $c, $d, $e, $f] = $this->matrix;

        return [$a * $x + $c * $y + $e, $b * $x + $d * $y + $f];
    }

    /** @return list<list<array{0:float,1:float}>> */
    private function allSubpaths(): array
    {
        $paths = $this->subpaths;
        if ($this->currentSubpath !== []) {
            $paths[] = $this->currentSubpath;
        }

        return $paths;
    }

    /**
     * @param  list<array{0:float,1:float}>  $poly
     * @param  array{0:int,1:int,2:int,3:int}  $rgba
     */
    private function fillPolygon(array $poly, array $rgba): void
    {
        $minY = $this->height;
        $maxY = 0;
        foreach ($poly as $pt) {
            $minY = min($minY, (int) floor($pt[1]));
            $maxY = max($maxY, (int) ceil($pt[1]));
        }
        $minY = max(0, $minY);
        $maxY = min($this->height - 1, $maxY);
        $n = count($poly);

        for ($y = $minY; $y <= $maxY; $y++) {
            $scanY = $y + 0.5;
            $intersections = [];
            for ($i = 0; $i < $n; $i++) {
                $j = ($i + 1) % $n;
                $y0 = $poly[$i][1];
                $y1 = $poly[$j][1];
                if (($y0 <= $scanY && $y1 > $scanY) || ($y1 <= $scanY && $y0 > $scanY)) {
                    $t = ($scanY - $y0) / ($y1 - $y0);
                    $intersections[] = $poly[$i][0] + $t * ($poly[$j][0] - $poly[$i][0]);
                }
            }
            sort($intersections);
            $cnt = count($intersections);
            for ($i = 0; $i + 1 < $cnt; $i += 2) {
                $xStart = max(0, (int) floor($intersections[$i]));
                $xEnd = min($this->width - 1, (int) ceil($intersections[$i + 1]) - 1);
                for ($x = $xStart; $x <= $xEnd; $x++) {
                    $this->blendPixel($x, $y, $rgba);
                }
            }
        }
    }

    /** @param array{0:int,1:int,2:int,3:int} $rgba */
    private function drawSegment(float $x0, float $y0, float $x1, float $y1, float $radius, array $rgba): void
    {
        $dx = $x1 - $x0;
        $dy = $y1 - $y0;
        $steps = max(1, (int) ceil(hypot($dx, $dy)));
        $rInt = max(0, (int) floor($radius));
        for ($i = 0; $i <= $steps; $i++) {
            $px = (int) round($x0 + ($dx * $i) / $steps);
            $py = (int) round($y0 + ($dy * $i) / $steps);
            for ($oy = -$rInt; $oy <= $rInt; $oy++) {
                for ($ox = -$rInt; $ox <= $rInt; $ox++) {
                    if ($ox * $ox + $oy * $oy <= ($radius + 0.5) * ($radius + 0.5)) {
                        $this->blendPixel($px + $ox, $py + $oy, $rgba);
                    }
                }
            }
        }
    }

    /** @param array{0:int,1:int,2:int,3:int} $rgba */
    private function paintTextPlaceholder(string $text, float $x, float $y, array $rgba): void
    {
        if ($text === '') {
            return;
        }
        $pt = $this->transformPoint($x, $y);
        $px = (int) round($pt[0]);
        $py = (int) round($pt[1]);
        $len = min(strlen($text) * 4, 200);
        for ($dx = 0; $dx < $len; $dx += 2) {
            $this->blendPixel($px + $dx, $py, $rgba);
        }
    }

    /** @param array{0:int,1:int,2:int,3:int} $rgba */
    private function blendPixel(int $x, int $y, array $rgba): void
    {
        if ($x < 0 || $x >= $this->width || $y < 0 || $y >= $this->height) {
            return;
        }
        $sA = ($rgba[3] / 255.0) * max(0.0, min(1.0, $this->globalAlpha));
        if ($sA <= 0.0) {
            return;
        }
        $off = ($y * $this->width + $x) * 4;
        $dR = ord($this->pixels[$off]);
        $dG = ord($this->pixels[$off + 1]);
        $dB = ord($this->pixels[$off + 2]);
        $dA = ord($this->pixels[$off + 3]) / 255.0;
        $outA = $sA + $dA * (1.0 - $sA);
        if ($outA <= 0.0) {
            return;
        }
        $outR = ($rgba[0] * $sA + $dR * $dA * (1.0 - $sA)) / $outA;
        $outG = ($rgba[1] * $sA + $dG * $dA * (1.0 - $sA)) / $outA;
        $outB = ($rgba[2] * $sA + $dB * $dA * (1.0 - $sA)) / $outA;
        $this->pixels[$off] = chr(max(0, min(255, (int) round($outR))));
        $this->pixels[$off + 1] = chr(max(0, min(255, (int) round($outG))));
        $this->pixels[$off + 2] = chr(max(0, min(255, (int) round($outB))));
        $this->pixels[$off + 3] = chr(max(0, min(255, (int) round($outA * 255.0))));
    }

    /** @return array{0:int,1:int,2:int,3:int} */
    private static function parseColor(string $color): array
    {
        $v = strtolower(trim($color));
        if ($v === 'transparent') {
            return [0, 0, 0, 0];
        }
        if ($v === 'white') {
            return [255, 255, 255, 255];
        }
        if ($v === 'black') {
            return [0, 0, 0, 255];
        }
        if (preg_match('/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i', $v, $m) === 1) {
            $h = $m[1];
            $l = strlen($h);
            if ($l === 3 || $l === 4) {
                return [
                    (int) hexdec($h[0].$h[0]),
                    (int) hexdec($h[1].$h[1]),
                    (int) hexdec($h[2].$h[2]),
                    $l === 4 ? (int) hexdec($h[3].$h[3]) : 255,
                ];
            }

            return [
                (int) hexdec(substr($h, 0, 2)),
                (int) hexdec(substr($h, 2, 2)),
                (int) hexdec(substr($h, 4, 2)),
                $l === 8 ? (int) hexdec(substr($h, 6, 2)) : 255,
            ];
        }
        if (preg_match('/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/', $v, $m) === 1) {
            return [
                min(255, (int) $m[1]),
                min(255, (int) $m[2]),
                min(255, (int) $m[3]),
                isset($m[4]) ? max(0, min(255, (int) round(((float) $m[4]) * 255.0))) : 255,
            ];
        }

        return [0, 0, 0, 255];
    }

    /** @return array{width:int,height:int,data:string}|null */
    private static function decodePng(string $bytes): ?array
    {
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
            return null;
        }
        $raw = @gzuncompress($idat);
        if (! is_string($raw)) {
            return null;
        }
        $ch = match ($colorType) {
            2 => 3,
            6 => 4,
            default => 0,
        };
        if ($ch === 0) {
            return null;
        }
        $stride = $w * $ch;
        $pos = 0;
        $out = '';
        for ($y = 0; $y < $h; $y++) {
            $pos++; // filter byte (basic)
            for ($x = 0; $x < $w; $x++) {
                $r = $raw[$pos++] ?? "\x00";
                $g = $raw[$pos++] ?? "\x00";
                $b = $raw[$pos++] ?? "\x00";
                $a = $ch === 4 ? ($raw[$pos++] ?? "\xFF") : "\xFF";
                $out .= $r.$g.$b.$a;
            }
        }

        return ['width' => $w, 'height' => $h, 'data' => $out];
    }
}
