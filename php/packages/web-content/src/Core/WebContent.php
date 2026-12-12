<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class WebContent extends Service
{
    protected function category(): string
    {
        return 'web-content';
    }

    protected function missing(): string
    {
        return 'Web content provider not configured. Call setProvider() first.';
    }

    public function fetchContent(mixed $source, mixed $options = null): mixed
    {
        return $this->forward('fetch', $source, $options);
    }

    public function extractContent(mixed $source, mixed $options = null): mixed
    {
        return $this->forward('extract', $source, $options);
    }
}
