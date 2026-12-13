<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;
use Molecule\Bonds;

final readonly class GitProvider
{
    private const SLOT = 'git-provider';

    public function __construct(private Bonds $bonds) {}

    /** @param object{id:string} $provider */
    public function registerGitProvider(object $provider): void
    {
        $this->bonds->bond(self::SLOT, $provider->id, $provider);
    }

    public function getGitProvider(string $id): ?object
    {
        return $this->bonds->get(self::SLOT, $id);
    }

    public function hasGitProvider(string $id): bool
    {
        return $this->bonds->isBonded(self::SLOT, $id);
    }

    public function clearGitProviders(): void
    {
        $this->bonds->unbondAll(self::SLOT);
    }

    public function requireGitProvider(string $id): object
    {
        $provider = $this->getGitProvider($id);
        if ($provider) {
            return $provider;
        }
        $names = array_keys($this->bonds->getAll(self::SLOT));
        sort($names, SORT_STRING);
        $help = $names ? 'Wired: '.implode(', ', $names).'.' : 'None are wired — call registerGitProvider() in setupBonds().';
        throw new LogicException('No git provider is wired for "'.$id.'". '.$help);
    }

    /** @return list<object> */
    public function listGitProviders(): array
    {
        $providers = $this->bonds->getAll(self::SLOT);
        ksort($providers, SORT_STRING | SORT_FLAG_CASE);

        return array_values($providers);
    }
}
