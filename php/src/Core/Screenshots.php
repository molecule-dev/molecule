<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Screenshots extends Service
{
    protected function category(): string
    {
        return 'screenshots';
    }

    protected function missing(): string
    {
        return 'Screenshot provider not configured. Call setProvider() first.';
    }

    public function capture(mixed $source, mixed $options = null): mixed
    {
        return $this->forward('capture', $source, $options);
    }
}
