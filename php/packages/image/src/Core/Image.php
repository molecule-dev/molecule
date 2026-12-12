<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Image extends Service
{
    protected function category(): string
    {
        return 'image';
    }

    protected function missing(): string
    {
        return 'Image provider not configured. Call setProvider() first.';
    }

    public function resize(mixed $input, mixed $options): mixed
    {
        return $this->forward('resize', $input, $options);
    }

    public function crop(mixed $input, mixed $options): mixed
    {
        return $this->forward('crop', $input, $options);
    }

    public function convert(mixed $input, mixed $format, mixed $quality = null): mixed
    {
        return $this->forward('convert', $input, $format, $quality);
    }

    public function thumbnail(mixed $input, mixed $size): mixed
    {
        return $this->forward('thumbnail', $input, $size);
    }

    public function optimize(mixed $input, mixed $options = null): mixed
    {
        return $this->forward('optimize', $input, $options);
    }

    public function getMetadata(mixed $input): mixed
    {
        return $this->forward('getMetadata', $input);
    }

    public function rotate(mixed $input, mixed $options): mixed
    {
        if (! is_callable([$this->getProvider(), 'rotate'])) {
            throw new \LogicException('The bonded image provider does not support rotation.');
        }

        return $this->forward('rotate', $input, $options);
    }

    public function flip(mixed $input): mixed
    {
        if (! is_callable([$this->getProvider(), 'flip'])) {
            throw new \LogicException('The bonded image provider does not support flip.');
        }

        return $this->forward('flip', $input);
    }

    public function flop(mixed $input): mixed
    {
        if (! is_callable([$this->getProvider(), 'flop'])) {
            throw new \LogicException('The bonded image provider does not support flop.');
        }

        return $this->forward('flop', $input);
    }
}
