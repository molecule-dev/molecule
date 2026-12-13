<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AIImageGeneration extends OptionalService
{
    protected function category(): string
    {
        return 'ai-image-generation';
    }

    protected function missing(): string
    {
        return 'AIImageGeneration provider not configured. Bond a ai-image-generation provider first.';
    }
}
