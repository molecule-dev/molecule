<?php

declare(strict_types=1);

namespace Molecule\Server;

use Molecule\Bonds;

final readonly class NestBondService
{
    public function __construct(public Bonds $registry) {}

    public function get(string $type, ?string $name = null): mixed
    {
        return $this->registry->get($type, $name);
    }

    public function require(string $type, ?string $name = null): mixed
    {
        return $this->registry->require($type, $name);
    }

    /** @return array<string,mixed> */
    public function getAll(string $type): array
    {
        return $this->registry->getAll($type);
    }

    public function bond(string $type, mixed $nameOrProvider, mixed $provider = null): void
    {
        if (func_num_args() === 3 && is_string($nameOrProvider)) {
            $this->registry->bond($type, $nameOrProvider, $provider);
        } else {
            $this->registry->bond($type, $nameOrProvider);
        }
    }

    public function isBonded(string $type, ?string $name = null): bool
    {
        return $this->registry->isBonded($type, $name);
    }

    public function unbond(string $type, ?string $name = null): bool
    {
        return $this->registry->unbond($type, $name);
    }
}
