<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;

final readonly class ContentModeration
{
    public function __construct(private Bonds $bonds)
    {
        $this->bonds->expectBond('content-moderation');
    }

    public function setProvider(object $provider): void
    {
        $this->bonds->bond('content-moderation', $provider);
    }

    public function getProvider(): ?object
    {
        return $this->bonds->get('content-moderation');
    }

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded('content-moderation');
    }

    public function requireProvider(): object
    {
        return $this->getProvider() ?? throw new \LogicException('Content moderation provider not configured. Bond a content-moderation provider first.');
    }

    public function setClassifier(object $provider): void
    {
        $this->bonds->bond('content-classifier', $provider);
    }

    public function hasClassifier(): bool
    {
        return $this->bonds->isBonded('content-classifier');
    }

    public function getClassifier(): ?object
    {
        return $this->bonds->get('content-classifier');
    }

    public function requireClassifier(): object
    {
        return $this->getClassifier() ?? throw new \LogicException('Content classifier not configured. Bond one with setClassifier() (e.g. @molecule/api-content-moderation-openai).');
    }
}
