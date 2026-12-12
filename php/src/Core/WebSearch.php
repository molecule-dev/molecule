<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class WebSearch extends OptionalService
{
    protected function category(): string
    {
        return 'web-search';
    }

    protected function missing(): string
    {
        return 'Web search provider not configured. Bond a web-search provider first (e.g. @molecule/api-web-search-brave).';
    }
}
