<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AISummarization extends NamedAI
{
    protected function category(): string
    {
        return 'ai-summarization';
    }

    protected function missing(): string
    {
        return 'AI summarization provider not configured. Bond an AI summarization provider first.';
    }
}
