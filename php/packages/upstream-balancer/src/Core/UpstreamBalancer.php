<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class UpstreamBalancer extends Service
{
    protected function category(): string
    {
        return 'upstream-balancer';
    }

    protected function missing(): string
    {
        return 'No upstream-balancer provider set. Bond one (e.g. @molecule/api-upstream-balancer-default) at startup.';
    }

    protected function required(): bool
    {
        return false;
    }

    public function pickUpstream(mixed $host, mixed $members): mixed
    {
        return $this->forward('pick', $host, $members);
    }

    public function pickRetryUpstream(mixed $host, mixed $avoid, mixed $members): mixed
    {
        return $this->forward('pickRetry', $host, $avoid, $members);
    }

    public function noteUpstreamFailure(mixed $upstream): void
    {
        $this->forward('noteFailure', $upstream);
    }

    public function noteUpstreamSuccess(mixed $upstream): void
    {
        $this->forward('noteSuccess', $upstream);
    }

    public function upstreamSuspect(mixed $upstream): mixed
    {
        return $this->forward('isSuspect', $upstream);
    }

    public function markUpstreamDraining(mixed $key): void
    {
        $this->forward('markDraining', $key);
    }

    public function clearUpstreamDraining(mixed $key): void
    {
        $this->forward('clearDraining', $key);
    }

    public function upstreamDraining(mixed $upstream): mixed
    {
        return $this->forward('isDraining', $upstream);
    }

    public function resetUpstreamBalancerForTest(): void
    {
        $this->forward('reset');
    }
}
