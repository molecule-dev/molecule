<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class DeployRollout extends Service
{
    protected function category(): string
    {
        return 'deploy-rollout';
    }

    protected function missing(): string
    {
        return 'No deploy-rollout provider set. Bond one (e.g. @molecule/api-deploy-rollout-default) at startup.';
    }

    protected function required(): bool
    {
        return false;
    }

    public function runRollout(mixed $options): mixed
    {
        return $this->forward('run', $options);
    }

    public function runInPlaceRollout(mixed $options): mixed
    {
        return $this->forward('runInPlace', $options);
    }
}
