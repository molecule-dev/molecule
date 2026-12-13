<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;
use Molecule\Bonds;

final readonly class Wearable
{
    public function __construct(private Bonds $registry) {}

    public function setProvider(string $name, object $provider): void
    {
        $this->registry->bond('wearable', $name, $provider);
    }

    public function getProvider(string $name): object
    {
        return $this->getOptionalProvider($name) ?? throw new LogicException("Wearable provider '$name' not configured. Call setProvider('$name', provider) first.");
    }

    public function getOptionalProvider(string $name): ?object
    {
        return $this->registry->get('wearable', $name);
    }

    public function hasProvider(string $name): bool
    {
        return $this->registry->isBonded('wearable', $name);
    }

    /** @return list<string> */
    public function listProviders(): array
    {
        return array_map('strval', array_keys($this->registry->getAll('wearable')));
    }
}
