<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AISpeech extends OptionalService
{
    protected function category(): string
    {
        return 'ai-speech';
    }

    protected function missing(): string
    {
        return 'AISpeech provider not configured. Bond a ai-speech provider first.';
    }
}
