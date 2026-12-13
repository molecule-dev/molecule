<?php

declare(strict_types=1);

namespace Molecule\Core;

use Closure;
use RuntimeException;

/**
 * @phpstan-type Tier array{planKey:string,category:string,name:string,limits:mixed}
 * @phpstan-type DefineTiersOptions array{tiers:array<string,Tier>,defaultPlanKey:string,categoryOrder:list<string>}
 */
final readonly class TierRegistry
{
    /** @var array<string,Tier> */
    private array $tiers;

    /** @var Tier */
    private array $defaultTier;

    /** @var list<Tier> */
    private array $allTiers;

    /** @var array<string,int> */
    private array $orderRanks;

    /** @var list<string> */
    private array $categoryOrder;

    /**
     * @param  DefineTiersOptions  $options
     * @param  (Closure(string):void)|null  $invalidator
     */
    public function __construct(array $options, ?I18n $i18n = null, private ?Closure $invalidator = null)
    {
        $tiers = $options['tiers'];
        $defaultPlanKey = $options['defaultPlanKey'];
        $categoryOrder = $options['categoryOrder'];

        if (! array_key_exists($defaultPlanKey, $tiers)) {
            $message = $i18n
                ? $i18n->t('entitlements.error.missingDefaultTier', ['planKey' => $defaultPlanKey], [
                    'defaultValue' => 'defineTiers: defaultPlanKey "{{planKey}}" not found in tiers record.',
                ])
                : "defineTiers: defaultPlanKey \"{$defaultPlanKey}\" not found in tiers record.";

            throw new RuntimeException($message);
        }

        $orderRanks = [];
        foreach ($categoryOrder as $index => $category) {
            $orderRanks[$category] = $index;
        }

        foreach ($tiers as $planKey => $tier) {
            $category = $tier['category'];
            if (! array_key_exists($category, $orderRanks)) {
                $message = $i18n
                    ? $i18n->t('entitlements.error.missingCategory', ['planKey' => (string) $planKey, 'category' => $category], [
                        'defaultValue' => 'defineTiers: tier "{{planKey}}" has category "{{category}}" which is not in categoryOrder.',
                    ])
                    : "defineTiers: tier \"{$planKey}\" has category \"{$category}\" which is not in categoryOrder.";

                throw new RuntimeException($message);
            }
        }

        $this->tiers = $tiers;
        $this->defaultTier = $tiers[$defaultPlanKey];
        $this->allTiers = array_values($tiers);
        $this->orderRanks = $orderRanks;
        $this->categoryOrder = $categoryOrder;
    }

    /** @param DefineTiersOptions $options */
    public static function define(array $options, ?I18n $i18n = null): self
    {
        return new self($options, $i18n);
    }

    /** @return Tier */
    public function findTier(?string $planKey): array
    {
        if ($planKey === null) {
            return $this->defaultTier;
        }

        return $this->tiers[$planKey] ?? $this->defaultTier;
    }

    /** @return Tier */
    public function getDefaultTier(): array
    {
        return $this->defaultTier;
    }

    /** @return list<Tier> */
    public function getAllTiers(): array
    {
        return $this->allTiers;
    }

    public function getCategoryRank(string $category): ?int
    {
        return $this->orderRanks[$category] ?? null;
    }

    public function getNextCategory(string $category): ?string
    {
        $rank = $this->orderRanks[$category] ?? null;
        if ($rank === null) {
            return null;
        }

        return $this->categoryOrder[$rank + 1] ?? null;
    }

    public function invalidateCache(string $userId): void
    {
        if ($this->invalidator !== null) {
            ($this->invalidator)($userId);
        }
    }
}
