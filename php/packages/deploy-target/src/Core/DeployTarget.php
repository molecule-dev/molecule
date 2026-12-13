<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;
use Molecule\Bonds;

final readonly class DeployTarget
{
    public const DEPLOY_TARGET_BOND_TYPE = 'deploy-target';

    public function __construct(private Bonds $bonds) {}

    public function setProvider(string $name, object $provider): void
    {
        $this->bonds->bond(self::DEPLOY_TARGET_BOND_TYPE, $name, $provider);
    }

    public function getProvider(string $name): ?object
    {
        return $this->bonds->get(self::DEPLOY_TARGET_BOND_TYPE, $name);
    }

    public function hasProvider(string $name): bool
    {
        return $this->bonds->isBonded(self::DEPLOY_TARGET_BOND_TYPE, $name);
    }

    public function requireProvider(string $name): object
    {
        return $this->getProvider($name) ?? throw new LogicException("No deploy target is bonded as '$name'. Bond one with setProvider('$name', provider).");
    }

    /** @return array<string,object> */
    public function listProviders(): array
    {
        return $this->bonds->getAll(self::DEPLOY_TARGET_BOND_TYPE);
    }
}
