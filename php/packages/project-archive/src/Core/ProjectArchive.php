<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;

final readonly class ProjectArchive
{
    public function __construct(private Bonds $bonds)
    {
        $this->bonds->expectBond('project-archive');
    }

    public function setProvider(object $provider): void
    {
        $this->bonds->bond('project-archive', $provider);
    }

    public function getProvider(): ?object
    {
        return $this->bonds->get('project-archive');
    }

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded('project-archive');
    }

    public function requireProvider(): object
    {
        return $this->getProvider() ?? throw new \LogicException('ProjectArchive provider not configured. Bond a project-archive provider first.');
    }

    public const ARCHIVE_FORMAT_VERSION = 3;

    public function setExternalStateProvider(object $provider): void
    {
        if (! isset($provider->kind) || ! is_string($provider->kind)) {
            throw new \InvalidArgumentException('Missing external state kind.');
        }
        $this->bonds->bond('project-archive-external-state', $provider->kind, $provider);
    }

    /** @return array<string,object> */
    public function getExternalStateProviders(): array
    {
        return $this->bonds->getAll('project-archive-external-state');
    }

    public function getExternalStateProvider(string $kind): ?object
    {
        return $this->getExternalStateProviders()[$kind] ?? null;
    }

    public function hasExternalStateProviders(): bool
    {
        return (bool) $this->getExternalStateProviders();
    }
}
