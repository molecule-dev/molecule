<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AIEmbeddings extends OptionalService
{
    protected function category(): string
    {
        return 'ai-embeddings';
    }

    protected function missing(): string
    {
        return 'AIEmbeddings provider not configured. Bond a ai-embeddings provider first.';
    }
}
