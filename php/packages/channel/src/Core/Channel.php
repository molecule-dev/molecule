<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;
use Molecule\Bonds;

final readonly class Channel
{
    public function __construct(private Bonds $registry)
    {
        $registry->expectBond('channel');
    }

    public function setProvider(string|object $nameOrProvider, ?object $provider = null): void
    {
        if (is_object($nameOrProvider)) {
            $this->registry->bond('channel', $nameOrProvider);

            return;
        }
        if (! $provider) {
            throw new LogicException('A named channel requires a provider.');
        }
        $this->registry->bond('channel', $nameOrProvider, $provider);
        if (! $this->hasProvider()) {
            $this->registry->bond('channel', $provider);
        }
    }

    public function getProvider(): ?object
    {
        return $this->registry->get('channel');
    }

    public function getProviderByName(string $name): ?object
    {
        return $this->registry->get('channel', $name);
    }

    /** @return array<string,object> */
    public function getAllProviders(): array
    {
        return $this->registry->getAll('channel');
    }

    public function hasProvider(?string $name = null): bool
    {
        return $this->registry->isBonded('channel', $name === '' ? null : $name);
    }

    public function requireProvider(): object
    {
        return $this->getProvider() ?? throw new LogicException('Channel provider not configured. Bond a channel provider first.');
    }

    public function requireProviderByName(string $name): object
    {
        return $this->getProviderByName($name) ?? throw new LogicException('Channel provider "'.$name.'" not configured. Bond it first.');
    }
}
