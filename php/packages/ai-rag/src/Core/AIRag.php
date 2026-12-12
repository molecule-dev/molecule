<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AIRag extends NamedAI
{
    protected function category(): string
    {
        return 'ai-rag';
    }

    protected function missing(): string
    {
        return 'AI RAG provider not configured. Bond an ai-rag provider first.';
    }
}
