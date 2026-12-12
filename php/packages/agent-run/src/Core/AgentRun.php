<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AgentRun extends OptionalService
{
    protected function category(): string
    {
        return 'agent-runtime';
    }

    protected function missing(): string
    {
        return 'Agent runtime provider not configured. Bond an agent-runtime provider first (e.g. @molecule/api-agent-runtime-claude-code).';
    }
}
