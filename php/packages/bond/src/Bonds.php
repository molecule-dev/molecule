<?php

declare(strict_types=1);

namespace Molecule;

use LogicException;

final class Bonds
{
    /** @var array<string,mixed> */
    private array $singletons = [];

    /** @var array<string,array<string,mixed>> */
    private array $named = [];

    /** @var array<string,true> */
    private array $expected = [];

    /** @var array<string,true> */
    private array $promoted = [];

    public function promote(string $type, object $provider): void
    {
        $this->bond($type, $provider);
        $this->promoted[$type] = true;
    }

    public function isPromoted(string $type): bool
    {
        return isset($this->promoted[$type]);
    }

    public function __construct(public bool $strict = false) {}

    public function configure(bool $strict): void
    {
        $this->strict = $strict;
    }

    public function getLogger(): Contracts\LogWriter
    {
        return new BondLogger($this);
    }

    public function getAnalytics(): BondAnalytics
    {
        return new BondAnalytics($this);
    }

    public function bond(string $type, mixed $nameOrProvider, mixed $provider = null): void
    {
        $name = func_num_args() === 3 && is_string($nameOrProvider) ? $nameOrProvider : null;
        if ($name === null && $nameOrProvider === null) {
            $this->unbond($type);

            return;
        }
        if ($this->strict && $this->isBonded($type, $name)) {
            $slot = $name === null ? $type : "$type:$name";
            throw new LogicException("Provider '$slot' is already bonded. Unbond first or disable strict mode.");
        }
        if ($name === null) {
            unset($this->promoted[$type]);
            $this->singletons[$type] = $nameOrProvider;
        } else {
            $this->named[$type][$name] = $provider;
        }
    }

    public function get(string $type, ?string $name = null): mixed
    {
        return $name === null ? ($this->singletons[$type] ?? null) : ($this->named[$type][$name] ?? null);
    }

    public function require(string $type, ?string $name = null): mixed
    {
        $provider = $this->get($type, $name);
        if (! $provider && $provider !== '0') {
            $slot = $name === null ? $type : "$type:$name";
            $args = $name === null ? "'$type'" : "'$type', '$name'";
            throw new LogicException("No '$slot' provider bonded. Bond one first using bond($args, provider).");
        }

        return $provider;
    }

    /** @return array<string,mixed> */
    public function getAll(string $type): array
    {
        return $this->named[$type] ?? [];
    }

    public function isBonded(string $type, ?string $name = null): bool
    {
        return $name === null ? array_key_exists($type, $this->singletons) : array_key_exists($name, $this->getAll($type));
    }

    public function unbond(string $type, ?string $name = null): bool
    {
        $present = $this->isBonded($type, $name);
        if ($name === null) {
            unset($this->promoted[$type],$this->singletons[$type]);
        } else {
            unset($this->named[$type][$name]);
        }

        return $present;
    }

    public function unbondAll(string $type): void
    {
        unset($this->promoted[$type],$this->singletons[$type], $this->named[$type]);
    }

    public function reset(): void
    {
        $this->promoted = $this->singletons = $this->named = [];
    }

    public function expectBond(string $type): void
    {
        $this->expected[$type] = true;
    }

    public function unexpectBond(string $type): void
    {
        unset($this->expected[$type]);
    }

    public function validateBonds(): void
    {
        $missing = $named = $errors = [];
        foreach (array_keys($this->expected) as $type) {
            if ($this->isBonded($type)) {
                continue;
            }
            if ($this->getAll($type)) {
                $named[] = $type;
            } else {
                $missing[] = $type;
            }
        }
        if ($missing) {
            $errors[] = 'Missing required bond providers: '.implode(', ', $missing).'. Wire them in setupBonds() before starting the server.';
        }
        if ($named) {
            $errors[] = 'Bond types expected as singletons but bonded ONLY as named providers: '.implode(', ', $named).'. These ARE wired — the bug is the expectBond() call in the core package for each type, which no setupBonds() wiring can satisfy. Either drop that expectBond() (if the category is named and/or optional) or have its setProvider promote a provider to the singleton.';
        }
        if ($errors) {
            throw new LogicException(implode(' ', $errors));
        }
    }
}
