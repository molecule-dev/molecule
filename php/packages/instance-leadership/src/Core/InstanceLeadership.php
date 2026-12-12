<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class InstanceLeadership extends Service
{
    protected function category(): string
    {
        return 'instance-leadership';
    }

    protected function missing(): string
    {
        return 'No instance-leadership provider set. Bond one (e.g. @molecule/api-instance-leadership-postgresql) at startup.';
    }

    protected function required(): bool
    {
        return false;
    }

    public function isLeader(): mixed
    {
        if (! $this->hasProvider()) {
            return false;
        }

        return $this->forward('isLeader');
    }

    public function leadershipState(): mixed
    {
        if (! $this->hasProvider()) {
            return 'follower';
        }

        return $this->forward('state');
    }

    public function acquireLeadership(mixed $options): void
    {
        $this->forward('acquire', $options);
    }

    public function releaseLeadership(): void
    {
        if (! $this->hasProvider()) {
            return;
        }

        $this->forward('release');
    }
}
