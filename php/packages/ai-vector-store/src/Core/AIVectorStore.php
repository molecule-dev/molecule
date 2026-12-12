<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AIVectorStore extends OptionalService
{
    protected function category(): string
    {
        return 'ai-vector-store';
    }

    protected function missing(): string
    {
        return 'AIVectorStore provider not configured. Bond a ai-vector-store provider first.';
    }
}
