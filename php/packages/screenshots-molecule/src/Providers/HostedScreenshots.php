<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedPages;
use Molecule\Core\HostedServiceError;

final readonly class HostedScreenshots extends HostedPages
{
    private const HINTS = [
        401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:screenshots" scope, and not revoked.',
        402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond your own screenshot provider (e.g. @molecule/api-screenshots-puppeteer).",
        413 => 'HTML is limited to 2,000,000 characters, the viewport to 3840×3840, the full-page height to 20,000 px, and the raster to 25 megapixels.',
        429 => 'Too many requests for this project right now. Slow down and retry.',
        503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.', ];

    /** @param array<string,mixed> $source
     * @param array<string,mixed>|null $options */
    public function capture(array $source, ?array $options = null): string
    {
        $data = $this->captureWithMeta($source, $options);
        $bytes = base64_decode($data['data'] ?? '', true);
        if ($bytes === false) {
            throw new HostedServiceError('Invalid screenshot data.', 502);
        }

        return $bytes;
    }

    /** @param array<string,mixed> $source
     * @param array<string,mixed>|null $options
     * @return array<mixed> */
    public function captureWithMeta(array $source, ?array $options = null): array
    {
        $body = $this->plan($source);
        if ($options !== null) {
            foreach (['width', 'height'] as $k) {
                $this->integer($options, $k, 16, 3840);
            }
            $scale = $options['scale'] ?? 1;
            if ((! is_int($scale) && ! is_float($scale)) || ! is_finite($scale) || $scale < 1 || $scale > 3) {
                $this->invalid('"options.scale" must be a number from 1 to 3.');
            }
            $this->integer($options, 'quality', 1, 100);
            $this->integer($options, 'delayMs', 0, 5000);
            if (array_key_exists('fullPage', $options) && ! is_bool($options['fullPage'])) {
                $this->invalid('"options.fullPage" must be a boolean.');
            }
            if (array_key_exists('format', $options) && ! in_array($options['format'], ['png', 'jpeg'], true)) {
                $this->invalid('"options.format" must be "png" or "jpeg".');
            }
            $width = $options['width'] ?? 1280;
            $height = ($options['fullPage'] ?? false) ? 20000 : ($options['height'] ?? 800);
            if ($width * $height * $scale * $scale > 25000000) {
                $this->invalid("The capture is {$width}×{$height} at scale $scale — over the 25000000-pixel budget. Reduce the viewport or the scale.");
            }
            $body['options'] = (object) $options;
        }

        return $this->service->post('screenshots/capture', $body, self::HINTS);
    }
}
