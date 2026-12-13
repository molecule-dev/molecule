<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AIDecisions extends NamedAI
{
    protected function category(): string
    {
        return 'ai-decisions';
    }

    protected function missing(): string
    {
        return 'AI decisions provider not configured. Bond an ai-decisions provider (Laya, Jev or the LLM bond) first.';
    }
}
