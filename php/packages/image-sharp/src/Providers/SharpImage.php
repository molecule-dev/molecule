<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

/**
 * Sharp-compatible ImageProvider matching `@molecule/api-image-sharp`.
 */
final readonly class SharpImage
{
    private int $defaultJpegQuality;

    private int $defaultWebpQuality;

    private int $defaultAvifQuality;

    private int $defaultPngCompression;

    private bool $stripMetadata;

    private ?int $limitInputPixels;

    /**
     * @param  array{
     *   defaultJpegQuality?:int,
     *   defaultWebpQuality?:int,
     *   defaultAvifQuality?:int,
     *   defaultPngCompression?:int,
     *   stripMetadata?:bool,
     *   progressive?:bool,
     *   limitInputPixels?:int|false
     * }  $config
     */
    public function __construct(array $config = [])
    {
        $this->defaultJpegQuality = $config['defaultJpegQuality'] ?? 80;
        $this->defaultWebpQuality = $config['defaultWebpQuality'] ?? 80;
        $this->defaultAvifQuality = $config['defaultAvifQuality'] ?? 50;
        $this->defaultPngCompression = $config['defaultPngCompression'] ?? 6;
        $this->stripMetadata = $config['stripMetadata'] ?? true;
        $limit = $config['limitInputPixels'] ?? null;
        $this->limitInputPixels = is_int($limit) ? $limit : null;
    }

    /**
     * @param  array{width?:int,height?:int,fit?:string,background?:string,withoutEnlargement?:bool}  $options
     */
    public function resize(string $input, array $options): string
    {
        $img = $this->load($input);
        $srcW = $img['width'];
        $srcH = $img['height'];
        $reqW = $options['width'] ?? null;
        $reqH = $options['height'] ?? null;
        $fit = $options['fit'] ?? 'cover';
        $noEnlarge = (bool) ($options['withoutEnlargement'] ?? false);

        if ($reqW === null && $reqH === null) {
            return $this->encodeFormat($srcW, $srcH, $img['pixels'], $img['format']);
        }

        if ($reqW !== null && $reqH === null) {
            $dstW = $noEnlarge ? min($srcW, $reqW) : $reqW;
            $dstH = max(1, (int) round($srcH * ($dstW / $srcW)));
            $pixels = SharpCodec::resize($srcW, $srcH, $img['pixels'], $dstW, $dstH);

            return $this->encodeFormat($dstW, $dstH, $pixels, $img['format']);
        }

        if ($reqW === null) {
            $dstH = $noEnlarge ? min($srcH, $reqH) : $reqH;
            $dstW = max(1, (int) round($srcW * ($dstH / $srcH)));
            $pixels = SharpCodec::resize($srcW, $srcH, $img['pixels'], $dstW, $dstH);

            return $this->encodeFormat($dstW, $dstH, $pixels, $img['format']);
        }

        $targetW = (int) $reqW;
        $targetH = (int) $reqH;
        if ($noEnlarge) {
            $targetW = min($srcW, $targetW);
            $targetH = min($srcH, $targetH);
        }

        if ($fit === 'fill') {
            $pixels = SharpCodec::resize($srcW, $srcH, $img['pixels'], $targetW, $targetH);

            return $this->encodeFormat($targetW, $targetH, $pixels, $img['format']);
        }

        if ($fit === 'inside' || $fit === 'contain') {
            $ratio = min($targetW / $srcW, $targetH / $srcH);
            $dstW = max(1, (int) round($srcW * $ratio));
            $dstH = max(1, (int) round($srcH * $ratio));
            $pixels = SharpCodec::resize($srcW, $srcH, $img['pixels'], $dstW, $dstH);

            return $this->encodeFormat($dstW, $dstH, $pixels, $img['format']);
        }

        if ($fit === 'outside') {
            $ratio = max($targetW / $srcW, $targetH / $srcH);
            $dstW = max(1, (int) round($srcW * $ratio));
            $dstH = max(1, (int) round($srcH * $ratio));
            $pixels = SharpCodec::resize($srcW, $srcH, $img['pixels'], $dstW, $dstH);

            return $this->encodeFormat($dstW, $dstH, $pixels, $img['format']);
        }

        // Default: 'cover'
        $ratio = max($targetW / $srcW, $targetH / $srcH);
        $scaledW = max(1, (int) round($srcW * $ratio));
        $scaledH = max(1, (int) round($srcH * $ratio));
        $scaled = SharpCodec::resize($srcW, $srcH, $img['pixels'], $scaledW, $scaledH);
        $left = (int) round(($scaledW - $targetW) / 2);
        $top = (int) round(($scaledH - $targetH) / 2);
        $cropped = SharpCodec::crop($scaledW, $scaledH, $scaled, $left, $top, $targetW, $targetH);

        return $this->encodeFormat($targetW, $targetH, $cropped, $img['format']);
    }

    /** @param array{left:int,top:int,width:int,height:int} $options */
    public function crop(string $input, array $options): string
    {
        $img = $this->load($input);
        $cropped = SharpCodec::crop($img['width'], $img['height'], $img['pixels'], $options['left'], $options['top'], $options['width'], $options['height']);

        return $this->encodeFormat($options['width'], $options['height'], $cropped, $img['format']);
    }

    public function convert(string $input, string $format, ?int $quality = null): string
    {
        $img = $this->load($input);

        return $this->encodeFormat($img['width'], $img['height'], $img['pixels'], $format, $quality);
    }

    public function thumbnail(string $input, int $size): string
    {
        return $this->resize($input, ['width' => $size, 'height' => $size, 'fit' => 'cover']);
    }

    /** @param array{quality?:int,format?:string,progressive?:bool,stripMetadata?:bool}|null $options */
    public function optimize(string $input, ?array $options = null): string
    {
        $img = $this->load($input);
        $format = $options['format'] ?? $img['format'];
        $quality = $options['quality'] ?? null;
        $strip = $options['stripMetadata'] ?? $this->stripMetadata;
        unset($strip);

        return $this->encodeFormat($img['width'], $img['height'], $img['pixels'], $format, $quality);
    }

    /** @return array{width:int,height:int,format:string,size:int,hasAlpha:bool,channels:int,density?:int} */
    public function getMetadata(string $input): array
    {
        $img = SharpCodec::decode($input);
        $meta = [
            'width' => $img['width'],
            'height' => $img['height'],
            'format' => $img['format'],
            'size' => strlen($input),
            'hasAlpha' => $img['hasAlpha'],
            'channels' => $img['channels'],
        ];
        if ($img['density'] !== null) {
            $meta['density'] = $img['density'];
        }

        return $meta;
    }

    /** @param array{angle:int|float,background?:string} $options */
    public function rotate(string $input, array $options): string
    {
        $img = $this->load($input);
        $rot = SharpCodec::rotate($img['width'], $img['height'], $img['pixels'], (float) $options['angle']);

        return $this->encodeFormat($rot['width'], $rot['height'], $rot['pixels'], $img['format']);
    }

    public function flip(string $input): string
    {
        $img = $this->load($input);
        $flipped = SharpCodec::flipVertical($img['width'], $img['height'], $img['pixels']);

        return $this->encodeFormat($img['width'], $img['height'], $flipped, $img['format']);
    }

    public function flop(string $input): string
    {
        $img = $this->load($input);
        $flopped = SharpCodec::flipHorizontal($img['width'], $img['height'], $img['pixels']);

        return $this->encodeFormat($img['width'], $img['height'], $flopped, $img['format']);
    }

    /** @return array{width:int,height:int,pixels:list<int>,format:string,hasAlpha:bool,channels:int,density:?int} */
    private function load(string $input): array
    {
        $img = SharpCodec::decode($input);
        if ($this->limitInputPixels !== null && ($img['width'] * $img['height']) > $this->limitInputPixels) {
            throw new RuntimeException('Input image exceeds pixel limit');
        }

        return $img;
    }

    /** @param list<int> $pixels */
    private function encodeFormat(int $width, int $height, array $pixels, string $format, ?int $quality = null): string
    {
        $q = match ($format) {
            'webp' => $quality ?? $this->defaultWebpQuality,
            'avif' => $quality ?? $this->defaultAvifQuality,
            default => $quality ?? $this->defaultJpegQuality,
        };

        return SharpCodec::encode($width, $height, $pixels, $format, $q, $this->defaultPngCompression);
    }
}
