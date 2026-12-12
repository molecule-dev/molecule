<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;
use Molecule\Bonds;

abstract readonly class Service
{
    abstract protected function category(): string;

    abstract protected function missing(): string;

    protected function required(): bool
    {
        return true;
    }

    final public function __construct(private Bonds $bonds)
    {
        if ($this->required()) {
            $bonds->expectBond($this->category());
        }
    }

    final public function hasProvider(): bool
    {
        return $this->bonds->isBonded($this->category());
    }

    final public function setProvider(object $provider): void
    {
        $this->bonds->bond($this->category(), $provider);
    }

    final protected function forward(string $method, mixed ...$arguments): mixed
    {
        $call = [$this->getProvider(), $method];
        if (! is_callable($call)) {
            throw new LogicException('The selected '.$this->category()." provider does not implement $method.");
        }

        return $call(...$arguments);
    }

    final public function getProvider(): object
    {
        $provider = $this->bonds->get($this->category());
        if (! is_object($provider)) {
            throw new LogicException($this->missing());
        }

        return $provider;
    }
}
