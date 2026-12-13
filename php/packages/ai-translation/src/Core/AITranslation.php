<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AITranslation extends OptionalService
{
    protected function category(): string
    {
        return 'ai-translation';
    }

    protected function missing(): string
    {
        return 'AITranslation provider not configured. Bond a ai-translation provider first.';
    }
}
