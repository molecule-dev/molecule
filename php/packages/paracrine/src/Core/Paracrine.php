<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;

final readonly class Paracrine
{
    public function __construct(private Bonds $bonds) {}

    public function setProvider(object $provider): void
    {
        $this->bonds->bond('paracrine', $provider);
    }

    public function getProvider(): ?object
    {
        return $this->bonds->get('paracrine');
    }

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded('paracrine');
    }

    public function requireProvider(): object
    {
        return $this->getProvider() ?? throw new \LogicException('No paracrine store is bonded. Bond one with setProvider(provider) — @molecule/api-paracrine-file is the zero-config local one.');
    }

    public const PARACRINE_BOND_TYPE = 'paracrine';

    public const PARACRINE_BROADCAST = '*';

    public const PARACRINE_AGENT_ID = '/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/D';

    public static function isParacrineAgentId(mixed $value): bool
    {
        return is_string($value) && preg_match(self::PARACRINE_AGENT_ID, $value) === 1;
    }
}
