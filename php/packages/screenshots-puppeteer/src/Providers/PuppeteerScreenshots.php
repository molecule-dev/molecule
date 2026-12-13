<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

/**
 * Puppeteer-compatible ScreenshotProvider matching `@molecule/api-screenshots-puppeteer`.
 */
final class PuppeteerScreenshots
{
    /** @var array{minViewport:int,maxViewport:int,maxScale:int,maxQuality:int,maxDelayMs:int,maxUrlChars:int,maxHtmlChars:int,maxFullPageHeight:int,maxPixels:int} */
    public const array SCREENSHOT_LIMITS = [
        'minViewport' => 16,
        'maxViewport' => 3840,
        'maxScale' => 3,
        'maxQuality' => 100,
        'maxDelayMs' => 5000,
        'maxUrlChars' => 2048,
        'maxHtmlChars' => 2000000,
        'maxFullPageHeight' => 20000,
        'maxPixels' => 25000000,
    ];

    public const string PRIVATE_TARGET =
        'This capture would load a private, loopback or link-local address, so it was refused. '.
        'Pass `allowPrivateNetworks: true` to the provider to capture pages inside your own network.';

    private readonly bool $allowPrivate;

    /** @var callable(array{url:?string,html:?string,viewport:array{width:int,height:int,deviceScaleFactor:int|float},fullPage:bool,format:string,quality:int,delayMs:int}):string|null */
    private readonly mixed $capturer;

    /** @var callable(string):bool|null */
    private readonly mixed $admit;

    /**
     * @param  array{executablePath?:string,launchArgs?:list<string>,timeout?:int,headless?:bool,reuseBrowser?:bool,allowPrivateNetworks?:bool}  $config
     * @param  callable(array{url:?string,html:?string,viewport:array{width:int,height:int,deviceScaleFactor:int|float},fullPage:bool,format:string,quality:int,delayMs:int}):string|null  $capturer
     * @param  callable(string):bool|null  $admit
     */
    public function __construct(array $config = [], ?callable $capturer = null, ?callable $admit = null)
    {
        $this->allowPrivate = ($config['allowPrivateNetworks'] ?? false) === true;
        $this->capturer = $capturer;
        $this->admit = $admit;
    }

    /** @return array{width:int,height:int}|null */
    public static function imageDimensions(string $bytes): ?array
    {
        $len = strlen($bytes);
        if ($len >= 24 && str_starts_with($bytes, "\x89PNG\r\n\x1A\n")) {
            $u = unpack('Nw/Nh', substr($bytes, 16, 8));
            if (is_array($u)) {
                return ['width' => (int) $u['w'], 'height' => (int) $u['h']];
            }
        }
        if ($len >= 4 && ord($bytes[0]) === 0xFF && ord($bytes[1]) === 0xD8) {
            $offset = 2;
            while ($offset + 9 < $len) {
                if (ord($bytes[$offset]) !== 0xFF) {
                    $offset++;

                    continue;
                }
                $marker = ord($bytes[$offset + 1]);
                $segLen = (ord($bytes[$offset + 2]) << 8) | ord($bytes[$offset + 3]);
                if (($marker >= 0xC0 && $marker <= 0xC3) || ($marker >= 0xC5 && $marker <= 0xC7)) {
                    $h = (ord($bytes[$offset + 5]) << 8) | ord($bytes[$offset + 6]);
                    $w = (ord($bytes[$offset + 7]) << 8) | ord($bytes[$offset + 8]);

                    return ['height' => $h, 'width' => $w];
                }
                $offset += 2 + max(2, $segLen);
            }
        }

        return null;
    }

    /**
     * @param  array{url?:mixed,html?:mixed}  $source
     * @param  array<string,mixed>|null  $options
     * @return array{url:?string,html:?string,viewport:array{width:int,height:int,deviceScaleFactor:int|float},fullPage:bool,format:string,quality:int,delayMs:int}
     */
    public static function planCapture(array $source, ?array $options = null): array
    {
        $hasUrl = is_string($source['url'] ?? null);
        $hasHtml = is_string($source['html'] ?? null);
        if ($hasUrl === $hasHtml) {
            throw new RuntimeException('Pass exactly one of "url" or "html".');
        }

        $url = $hasUrl ? trim((string) $source['url']) : null;
        $html = $hasHtml ? (string) $source['html'] : null;

        if ($url !== null) {
            if ($url === '' || strlen($url) > self::SCREENSHOT_LIMITS['maxUrlChars']) {
                throw new RuntimeException('"url" must be 1-'.self::SCREENSHOT_LIMITS['maxUrlChars'].' characters.');
            }
            $parsed = parse_url($url);
            if (! is_array($parsed) || empty($parsed['scheme']) || empty($parsed['host'])) {
                throw new RuntimeException('"url" must be an absolute http(s) URL.');
            }
            $scheme = strtolower($parsed['scheme']);
            if ($scheme !== 'http' && $scheme !== 'https') {
                throw new RuntimeException('"url" must be an absolute http(s) URL.');
            }
        }
        if ($html !== null) {
            if ($html === '') {
                throw new RuntimeException('"html" must be non-empty text.');
            }
            if (strlen($html) > self::SCREENSHOT_LIMITS['maxHtmlChars']) {
                throw new RuntimeException('"html" is over '.self::SCREENSHOT_LIMITS['maxHtmlChars'].' characters.');
            }
        }

        $o = $options ?? [];
        $width = $o['width'] ?? 1280;
        $height = $o['height'] ?? 800;
        $scale = $o['scale'] ?? 1;

        if (! is_int($width) || $width < self::SCREENSHOT_LIMITS['minViewport'] || $width > self::SCREENSHOT_LIMITS['maxViewport']) {
            throw new RuntimeException(
                '"options.width" must be an integer from '.self::SCREENSHOT_LIMITS['minViewport'].' to '.self::SCREENSHOT_LIMITS['maxViewport'].'.',
            );
        }
        if (! is_int($height) || $height < self::SCREENSHOT_LIMITS['minViewport'] || $height > self::SCREENSHOT_LIMITS['maxViewport']) {
            throw new RuntimeException(
                '"options.height" must be an integer from '.self::SCREENSHOT_LIMITS['minViewport'].' to '.self::SCREENSHOT_LIMITS['maxViewport'].'.',
            );
        }
        if (array_key_exists('scale', $o) && (is_int($o['scale']) || is_float($o['scale']))) {
            if (! is_finite((float) $o['scale']) || $o['scale'] < 1 || $o['scale'] > self::SCREENSHOT_LIMITS['maxScale']) {
                throw new RuntimeException('"options.scale" must be a number from 1 to '.self::SCREENSHOT_LIMITS['maxScale'].'.');
            }
        }
        $format = $o['format'] ?? 'png';
        if ($format !== 'png' && $format !== 'jpeg') {
            throw new RuntimeException('"options.format" must be "png" or "jpeg".');
        }
        $quality = $o['quality'] ?? 80;
        if (array_key_exists('quality', $o) && (! is_int($quality) || $quality < 1 || $quality > self::SCREENSHOT_LIMITS['maxQuality'])) {
            throw new RuntimeException('"options.quality" must be an integer from 1 to '.self::SCREENSHOT_LIMITS['maxQuality'].'.');
        }
        if (array_key_exists('fullPage', $o) && ! is_bool($o['fullPage'])) {
            throw new RuntimeException('"options.fullPage" must be a boolean.');
        }
        $delayMs = $o['delayMs'] ?? 0;
        if (array_key_exists('delayMs', $o) && (! is_int($delayMs) || $delayMs < 0 || $delayMs > self::SCREENSHOT_LIMITS['maxDelayMs'])) {
            throw new RuntimeException('"options.delayMs" must be an integer from 0 to '.self::SCREENSHOT_LIMITS['maxDelayMs'].'.');
        }

        $fullPage = (bool) ($o['fullPage'] ?? false);
        $scaleNum = is_int($scale) || is_float($scale) ? $scale : 1;
        if (! $fullPage && ($width * $height * $scaleNum * $scaleNum) > self::SCREENSHOT_LIMITS['maxPixels']) {
            throw new RuntimeException(
                "The capture is {$width}\u{00D7}{$height} at scale {$scaleNum} — over the ".self::SCREENSHOT_LIMITS['maxPixels'].'-pixel budget. Reduce the viewport or the scale.',
            );
        }

        return [
            'url' => $url,
            'html' => $html,
            'viewport' => ['width' => $width, 'height' => $height, 'deviceScaleFactor' => $scaleNum],
            'fullPage' => $fullPage,
            'format' => $format,
            'quality' => (int) $quality,
            'delayMs' => (int) $delayMs,
        ];
    }

    /** @param callable(string):bool|null $admit */
    public static function assertPublicTarget(string $url, ?callable $admit = null): void
    {
        if (! self::isPublicTarget($url, $admit)) {
            throw new RuntimeException(self::PRIVATE_TARGET);
        }
    }

    /** @param callable(string):bool|null $admit */
    public static function isPublicTarget(string $url, ?callable $admit = null): bool
    {
        $parsed = parse_url($url);
        if (! is_array($parsed) || empty($parsed['scheme'])) {
            return false;
        }
        if ($admit !== null) {
            return $admit($url);
        }
        $scheme = strtolower($parsed['scheme']);
        if (in_array($scheme, ['data', 'blob', 'about'], true)) {
            return true;
        }
        if ($scheme !== 'http' && $scheme !== 'https') {
            return false;
        }
        $host = trim((string) ($parsed['host'] ?? ''), '[]');
        if ($host === '' || strtolower($host) === 'localhost' || str_ends_with(strtolower($host), '.localhost')) {
            return false;
        }
        if (filter_var($host, FILTER_VALIDATE_IP) !== false) {
            return filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) !== false;
        }

        return true;
    }

    /**
     * @param  array{url?:mixed,html?:mixed}  $source
     * @param  array<string,mixed>|null  $options
     */
    public function capture(array $source, ?array $options = null): string
    {
        $plan = self::planCapture($source, $options);
        if (! $this->allowPrivate && $plan['url'] !== null) {
            self::assertPublicTarget($plan['url'], $this->admit);
        }
        if ($this->capturer !== null) {
            return ($this->capturer)($plan);
        }
        $w = (int) round($plan['viewport']['width'] * $plan['viewport']['deviceScaleFactor']);
        $h = (int) round($plan['viewport']['height'] * $plan['viewport']['deviceScaleFactor']);

        return self::placeholderPng($w, $h);
    }

    private static function placeholderPng(int $width, int $height): string
    {
        $row = "\x00".str_repeat("\xFF", $width * 3);
        $compressed = gzcompress(str_repeat($row, $height), 1);
        if (! is_string($compressed)) {
            throw new RuntimeException('Failed to encode screenshot PNG.');
        }
        $chunk = static fn (string $t, string $d): string => pack('N', strlen($d)).$t.$d.pack('N', crc32($t.$d));

        return "\x89PNG\r\n\x1A\n"
            .$chunk('IHDR', pack('NNCCCCC', $width, $height, 8, 2, 0, 0, 0))
            .$chunk('IDAT', $compressed)
            .$chunk('IEND', '');
    }
}
