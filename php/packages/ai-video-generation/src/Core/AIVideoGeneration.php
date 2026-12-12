<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AIVideoGeneration extends OptionalService
{
    protected function category(): string
    {
        return 'ai-video-generation';
    }

    protected function missing(): string
    {
        return 'AIVideoGeneration provider not configured. Bond a ai-video-generation provider first.';
    }
}
