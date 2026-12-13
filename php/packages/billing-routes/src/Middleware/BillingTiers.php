<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use InvalidArgumentException;
use RuntimeException;

/**
 * @phpstan-type TierDef array{id:string,name:string,priceMonthly?:int|float,priceYearly?:int|float,features:list<string>,limits?:array<string,mixed>,stripePriceId?:?string}
 */
final readonly class BillingTiers
{
    /** @var list<TierDef> */
    private array $tiers;

    /** @var array<string,TierDef> */
    private array $byId;

    /** @var array<string,int> */
    private array $orderRanks;

    /** @param list<TierDef> $tiers */
    public function __construct(array $tiers)
    {
        if ($tiers === []) {
            throw new InvalidArgumentException('defineTiers: at least one tier is required.');
        }

        $byId = [];
        $orderRanks = [];
        $list = [];
        foreach ($tiers as $index => $tier) {
            $id = $tier['id'];
            if (array_key_exists($id, $byId)) {
                throw new InvalidArgumentException("defineTiers: duplicate tier id \"{$id}\".");
            }
            $byId[$id] = $tier;
            $orderRanks[$id] = $index;
            $list[] = $tier;
        }

        $this->tiers = $list;
        $this->byId = $byId;
        $this->orderRanks = $orderRanks;
    }

    /** @param list<TierDef> $tiers */
    public static function define(array $tiers): self
    {
        return new self($tiers);
    }

    /** @return list<TierDef> */
    public function getPricingTiers(): array
    {
        return $this->tiers;
    }

    /** @return TierDef|null */
    public function getTierById(string $id): ?array
    {
        return $this->byId[$id] ?? null;
    }

    /** @return TierDef */
    public function requireTier(string $id): array
    {
        $tier = $this->byId[$id] ?? null;
        if ($tier === null) {
            throw new RuntimeException("defineTiers: unknown tier id \"{$id}\".");
        }

        return $tier;
    }

    public function tierAtLeast(string $tierId, string $minimumId): bool
    {
        $rank = $this->orderRanks[$tierId] ?? null;
        $minRank = $this->orderRanks[$minimumId] ?? null;
        if ($rank === null || $minRank === null) {
            return false;
        }

        return $rank >= $minRank;
    }
}
