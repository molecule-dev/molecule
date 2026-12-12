<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AIAgents extends NamedAI
{
    protected function category(): string
    {
        return 'ai-agents';
    }

    protected function missing(): string
    {
        return 'AI agents provider not configured. Bond an ai-agents provider first.';
    }

    protected function ambiguous(): string
    {
        return 'Multiple named AI agents providers are bonded and no default was set. Use getProviderByName(name) to select one.';
    }
}
