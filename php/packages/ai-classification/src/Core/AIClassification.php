<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AIClassification extends NamedAI
{
    protected function category(): string
    {
        return 'ai-classification';
    }

    protected function missing(): string
    {
        return 'AI classification provider not configured. Bond an ai-classification provider first.';
    }
}
