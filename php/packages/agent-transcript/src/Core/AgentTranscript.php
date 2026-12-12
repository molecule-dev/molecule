<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class AgentTranscript extends Service
{
    protected function category(): string
    {
        return 'agent-transcript';
    }

    protected function missing(): string
    {
        return 'Agent transcript reader not configured. Call setProvider() first.';
    }

    public function canReadTranscript(mixed $input): mixed
    {
        return $this->forward('detect', $input);
    }

    public function readTranscript(mixed $input): mixed
    {
        return $this->forward('read', $input);
    }
}
