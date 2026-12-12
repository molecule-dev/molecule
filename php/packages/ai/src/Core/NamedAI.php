<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;
use Molecule\Bonds;

abstract readonly class NamedAI
{
    abstract protected function category(): string;

    abstract protected function missing(): string;

    protected function ambiguous(): ?string
    {
        return null;
    }

    public function __construct(private Bonds $bonds)
    {
        $bonds->expectBond($this->category());
    }

    public function setProvider(string|object $nameOrProvider, ?object $provider = null): void
    {
        $type = $this->category();
        if (is_object($nameOrProvider)) {
            $this->bonds->bond($type, $nameOrProvider);

            return;
        }
        if (! $provider) {
            throw new LogicException('A named registration requires a provider.');
        }
        $this->bonds->bond($type, $nameOrProvider, $provider);
        if (! $this->bonds->isBonded($type)) {
            $this->bonds->promote($type, $provider);
        }
    }

    public function getProvider(): ?object
    {
        $type = $this->category();
        $single = $this->bonds->get($type);
        $named = $this->getAllProviders();
        if ($single) {
            if ($this->ambiguous() !== null && $this->bonds->isPromoted($type) && count($named) > 1) {
                return null;
            }

            return $single;
        }

        return count($named) === 1 ? array_values($named)[0] : null;
    }

    public function getProviderByName(string $name): ?object
    {
        return $this->bonds->get($this->category(), $name);
    }

    /** @return array<string,object> */
    public function getAllProviders(): array
    {
        return $this->bonds->getAll($this->category());
    }

    public function hasProvider(?string $name = null): bool
    {
        return $name !== null && $name !== '' ? $this->bonds->isBonded($this->category(), $name) : $this->getProvider() !== null;
    }

    public function requireProvider(): object
    {
        $provider = $this->getProvider();
        if ($provider) {
            return $provider;
        }
        if (count($this->getAllProviders()) > 1 && ($message = $this->ambiguous()) !== null) {
            throw new LogicException($message);
        }
        throw new LogicException($this->missing());
    }
}
