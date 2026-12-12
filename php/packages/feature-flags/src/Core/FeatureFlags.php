<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class FeatureFlags extends Service
{
    protected function category(): string
    {
        return 'feature-flags';
    }

    protected function missing(): string
    {
        return "Feature flag provider not configured. Bond one first using bond('feature-flags', provider).";
    }

    public function isEnabled(mixed $flag, mixed $context = null): mixed
    {
        return $this->forward('isEnabled', $flag, $context);
    }

    public function getFlag(mixed $flag): mixed
    {
        return $this->forward('getFlag', $flag);
    }

    public function setFlag(mixed $flag): mixed
    {
        return $this->forward('setFlag', $flag);
    }

    public function getAllFlags(): mixed
    {
        return $this->forward('getAllFlags');
    }

    public function deleteFlag(mixed $flag): mixed
    {
        return $this->forward('deleteFlag', $flag);
    }

    public function evaluateForUser(mixed $userId, mixed $flags = null): mixed
    {
        return $this->forward('evaluateForUser', $userId, $flags);
    }
}
