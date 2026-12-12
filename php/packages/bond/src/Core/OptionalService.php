<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;
use Molecule\Bonds;

abstract readonly class OptionalService
{
    abstract protected function category(): string;

    abstract protected function missing(): string;

    final public function __construct(private Bonds $bonds)
    {
        $bonds->expectBond($this->category());
    }

    final public function setProvider(object $provider, ?string $name = null): void
    {
        if ($name === null) {
            $this->bonds->bond($this->category(), $provider);
        } else {
            $this->bonds->bond($this->category(), $name, $provider);
        }
    }

    final public function getProvider(?string $name = null): ?object
    {
        return $this->bonds->get($this->category(), $name);
    }

    final public function hasProvider(?string $name = null): bool
    {
        return $this->bonds->isBonded($this->category(), $name);
    }

    final public function requireProvider(?string $name = null): object
    {
        return $this->getProvider($name) ?? throw new LogicException($this->missing().($name !== null ? " (named provider: '$name')" : ''));
    }
}
