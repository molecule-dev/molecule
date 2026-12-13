<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedBinary;

final readonly class HostedImage extends HostedBinary
{
    protected const int TIMEOUT = 30000;

    /** @param array<array-key,array<string,mixed>> $ops
     * @return array<string,mixed> */
    public function transform(string $input, array $ops): array
    {
        $size = strlen($input);
        if (! $size) {
            $this->invalid('The image is empty.');
        }
        if ($size > self::LIMIT) {
            $this->oversized("The image is $size bytes; the limit is 8388608.");
        }
        if (! $ops || ! array_is_list($ops)) {
            $this->invalid('"ops" must be a non-empty array of pipeline steps.');
        }
        if (count($ops) > 6) {
            $this->oversized(count($ops).' ops is over the limit of 6.');
        }

        return $this->send('image/transform', ['image' => base64_encode($input), 'ops' => $ops]);
    }

    /** @param array<string,mixed> $options */
    private function step(string $input, string $op, array $options = []): string
    {
        return $this->decode($this->transform($input, [['op' => $op, ...$options]]));
    }

    /** @param array<string,mixed> $options */
    public function resize(string $input, array $options): string
    {
        return $this->step($input, 'resize', $options);
    }

    /** @param array<string,mixed> $options */
    public function crop(string $input, array $options): string
    {
        return $this->step($input, 'crop', $options);
    }

    public function convert(string $input, string $format, ?int $quality = null): string
    {
        return $this->step($input, 'convert', $quality === null ? compact('format') : compact('format', 'quality'));
    }

    public function thumbnail(string $input, int $size): string
    {
        return $this->step($input, 'thumbnail', compact('size'));
    }

    /** @param array<string,mixed>|null $options */
    public function optimize(string $input, ?array $options = null): string
    {
        return $this->step($input, 'optimize', $options ?? []);
    }

    /** @param array<string,mixed> $options */
    public function rotate(string $input, array $options): string
    {
        return $this->step($input, 'rotate', $options);
    }

    public function flip(string $input): string
    {
        return $this->step($input, 'flip');
    }

    public function flop(string $input): string
    {
        return $this->step($input, 'flop');
    }

    public function getMetadata(): never
    {
        $this->invalid("The hosted image service does not serve metadata-only reads — every transform() response carries the final image's width, height, format and bytes.");
    }
}
