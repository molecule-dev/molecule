<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

/**
 * Jimp-compatible ImageProvider matching `@molecule/api-image-jimp`.
 */
final readonly class JimpImage
{
    /** @var list<string> */
    public const array SUPPORTED_FORMATS = ['jpeg', 'png', 'gif', 'tiff'];

    private int $defaultJpegQuality;

    /** @param array{defaultJpegQuality?:int} $config */
    public function __construct(array $config = [])
    {
        $this->defaultJpegQuality = $config['defaultJpegQuality'] ?? 80;
    }

    /** @return list<string> */
    public static function getSupportedFormats(): array
    {
        return self::SUPPORTED_FORMATS;
    }

    /** @param array{width?:int,height?:int} $options */
    public function resize(string $input, array $options): string
    {
        $img = $this->load($input);
        $w = $options['width'] ?? null;
        $h = $options['height'] ?? null;
        if ($w !== null && $h !== null) {
            $dstW = $w;
            $dstH = $h;
        } elseif ($w !== null) {
            $dstW = $w;
            $dstH = max(1, (int) round($img['height'] * ($w / $img['width'])));
        } elseif ($h !== null) {
            $dstH = $h;
            $dstW = max(1, (int) round($img['width'] * ($h / $img['height'])));
        } else {
            return JimpCodec::encode($img['width'], $img['height'], $img['pixels'], $img['format'], $this->defaultJpegQuality);
        }

        $resized = JimpCodec::resize($img['width'], $img['height'], $img['pixels'], $dstW, $dstH);

        return JimpCodec::encode($dstW, $dstH, $resized, $img['format'], $this->defaultJpegQuality);
    }

    /** @param array{left:int,top:int,width:int,height:int} $options */
    public function crop(string $input, array $options): string
    {
        $img = $this->load($input);
        $cropped = JimpCodec::crop($img['width'], $img['height'], $img['pixels'], $options['left'], $options['top'], $options['width'], $options['height']);

        return JimpCodec::encode($options['width'], $options['height'], $cropped, $img['format'], $this->defaultJpegQuality);
    }

    public function convert(string $input, string $format, ?int $quality = null): string
    {
        self::assertOutputFormat($format);
        $img = $this->load($input);

        return JimpCodec::encode($img['width'], $img['height'], $img['pixels'], $format, $quality ?? $this->defaultJpegQuality);
    }

    public function thumbnail(string $input, int $size): string
    {
        $img = $this->load($input);
        $ratio = max($size / $img['width'], $size / $img['height']);
        $newW = max(1, (int) round($img['width'] * $ratio));
        $newH = max(1, (int) round($img['height'] * $ratio));
        $resized = JimpCodec::resize($img['width'], $img['height'], $img['pixels'], $newW, $newH);
        $x = (int) round(($newW - $size) / 2);
        $y = (int) round(($newH - $size) / 2);
        $cropped = JimpCodec::crop($newW, $newH, $resized, $x, $y, $size, $size);

        return JimpCodec::encode($size, $size, $cropped, $img['format'], $this->defaultJpegQuality);
    }

    /** @param array{quality?:int,format?:string,progressive?:bool,stripMetadata?:bool}|null $options */
    public function optimize(string $input, ?array $options = null): string
    {
        if (isset($options['format'])) {
            self::assertOutputFormat($options['format']);
        }
        $img = $this->load($input);
        $targetFormat = $options['format'] ?? $img['format'];
        $quality = $options['quality'] ?? $this->defaultJpegQuality;

        return JimpCodec::encode($img['width'], $img['height'], $img['pixels'], $targetFormat, $quality);
    }

    /** @return array{width:int,height:int,format:string,size:int,hasAlpha:bool} */
    public function getMetadata(string $input): array
    {
        $img = $this->load($input);

        return [
            'width' => $img['width'],
            'height' => $img['height'],
            'format' => $img['format'],
            'size' => strlen($input),
            'hasAlpha' => $img['hasAlpha'],
        ];
    }

    /** @param array{angle:int|float,background?:string} $options */
    public function rotate(string $input, array $options): string
    {
        $img = $this->load($input);
        $rot = JimpCodec::rotate($img['width'], $img['height'], $img['pixels'], (float) $options['angle']);

        return JimpCodec::encode($rot['width'], $rot['height'], $rot['pixels'], $img['format'], $this->defaultJpegQuality);
    }

    public function flip(string $input): string
    {
        $img = $this->load($input);
        $flipped = JimpCodec::flipVertical($img['width'], $img['height'], $img['pixels']);

        return JimpCodec::encode($img['width'], $img['height'], $flipped, $img['format'], $this->defaultJpegQuality);
    }

    public function flop(string $input): string
    {
        $img = $this->load($input);
        $flopped = JimpCodec::flipHorizontal($img['width'], $img['height'], $img['pixels']);

        return JimpCodec::encode($img['width'], $img['height'], $flopped, $img['format'], $this->defaultJpegQuality);
    }

    /** @return array{width:int,height:int,pixels:list<int>,format:string,hasAlpha:bool} */
    private function load(string $input): array
    {
        $unsupported = self::detectUnsupportedInput($input);
        if ($unsupported !== null) {
            throw self::unsupportedFormatError($unsupported, 'input');
        }

        return JimpCodec::decode($input);
    }

    private static function assertOutputFormat(string $format): void
    {
        if (! in_array($format, self::SUPPORTED_FORMATS, true)) {
            throw self::unsupportedFormatError($format, 'output');
        }
    }

    private static function detectUnsupportedInput(string $input): ?string
    {
        if (strlen($input) < 12) {
            return null;
        }
        if (substr($input, 0, 4) === 'RIFF' && substr($input, 8, 4) === 'WEBP') {
            return 'webp';
        }
        if (substr($input, 4, 4) === 'ftyp') {
            $brand = substr($input, 8, 4);
            if ($brand === 'avif' || $brand === 'avis') {
                return 'avif';
            }
        }

        return null;
    }

    private static function unsupportedFormatError(string $format, string $direction): RuntimeException
    {
        return new RuntimeException(
            "jimp does not support the \"{$format}\" {$direction} format — ".
            'use @molecule/api-image-sharp for WebP/AVIF. '.
            'jimp supports: '.implode(', ', self::SUPPORTED_FORMATS).'.',
        );
    }
}
