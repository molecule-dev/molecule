<?php

declare(strict_types=1);

namespace Molecule\Core;

use Closure;
use DateTimeImmutable;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use LogicException;
use Molecule\Bonds;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * @phpstan-import-type Tier from TierRegistry
 * @phpstan-import-type DefineTiersOptions from TierRegistry
 *
 * @phpstan-type PlanCacheEntry array{planKey:?string,expiresAt:int,planExpiresAt:?string}
 * @phpstan-type LimitErrorPayload array{error:string,limitType:string,currentLimit:int|float,upgradedLimit:int|float|null,currentTier:string,upgradeTier:?string,requiresSignup:bool,retryAfter?:int|float}
 */
final class Entitlements
{
    public const string BOND_TYPE = 'entitlements';

    private const int DEFAULT_TTL_MS = 300_000;

    private const int DEFAULT_MAX_ENTRIES = 50_000;

    private readonly I18n $i18n;

    private int $ttlMs = self::DEFAULT_TTL_MS;

    private int $maxEntries = self::DEFAULT_MAX_ENTRIES;

    /** @var Closure(?string,?string,string):?string */
    private Closure $resolveEffective;

    /** @var array<string,PlanCacheEntry> */
    private array $cache = [];

    /** @param (Closure():int)|null $clock */
    public function __construct(
        private readonly Bonds $bonds,
        ?I18n $i18n = null,
        private readonly ?Closure $clock = null,
    ) {
        $bonds->expectBond(self::BOND_TYPE);
        $this->i18n = $i18n ?? new I18n($bonds);
        $this->resolveEffective = static fn (?string $planKey, ?string $planExpiresAt, string $userId): ?string => $planKey;
    }

    public function setProvider(object $provider): void
    {
        $this->bonds->bond(self::BOND_TYPE, $provider);
    }

    public function getProvider(): object
    {
        $provider = $this->bonds->get(self::BOND_TYPE);
        if (! is_object($provider)) {
            throw new LogicException($this->i18n->t('entitlements.error.noProvider', null, [
                'defaultValue' => 'Entitlements provider not configured. Call setProvider(tierRegistry) at startup.',
            ]));
        }

        return $provider;
    }

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded(self::BOND_TYPE);
    }

    /** @param DefineTiersOptions $options */
    public function defineTiers(array $options): TierRegistry
    {
        return new TierRegistry($options, $this->i18n, $this->invalidateCachedPlanKey(...));
    }

    /** @param array{ttlMs?:int,maxEntries?:int,effectivePlanKeyResolver?:(Closure(?string,?string,string):?string)|null} $options */
    public function configurePlanCache(array $options = []): void
    {
        if (isset($options['ttlMs'])) {
            $this->ttlMs = $options['ttlMs'];
        }
        if (isset($options['maxEntries'])) {
            $this->maxEntries = $options['maxEntries'];
        }
        if (array_key_exists('effectivePlanKeyResolver', $options)) {
            $this->resolveEffective = $options['effectivePlanKeyResolver']
                ?? static fn (?string $planKey, ?string $planExpiresAt, string $userId): ?string => $planKey;
        }
    }

    public function clearPlanCache(): void
    {
        $this->cache = [];
    }

    public function planCacheSize(): int
    {
        return count($this->cache);
    }

    public function getCachedPlanKey(string $userId): ?string
    {
        return $this->getCachedPlanState($userId)['planKey'];
    }

    /** @return array{planKey:?string,planExpiresAt:?string} */
    public function getCachedPlanState(string $userId): array
    {
        $now = $this->nowMs();
        $cached = $this->cache[$userId] ?? null;

        if ($cached !== null && $cached['expiresAt'] > $now) {
            return ['planKey' => $cached['planKey'], 'planExpiresAt' => $cached['planExpiresAt']];
        }

        $store = $this->bonds->get('datastore');
        if (! is_object($store) || ! is_callable([$store, 'findById'])) {
            throw new LogicException('DataStore not configured. Call setStore() first.');
        }

        /** @var array<string,mixed>|null $user */
        $user = $store->findById('users', $userId);
        $rawExpiry = isset($user['planExpiresAt']) && is_string($user['planExpiresAt']) ? $user['planExpiresAt'] : null;

        if (! empty($user['isAnonymous'])) {
            $planKey = 'anonymous';
        } else {
            $planKey = isset($user['planKey']) && is_string($user['planKey']) ? $user['planKey'] : null;
            if ($planKey !== null && $planKey !== '' && $rawExpiry !== null && $rawExpiry !== '') {
                $parsedExpiry = self::parseTimestampMs($rawExpiry);
                if ($parsedExpiry !== null && $parsedExpiry < $now) {
                    $planKey = null;
                }
            }
            $planKey = ($this->resolveEffective)($planKey, $rawExpiry, $userId);
        }

        if (count($this->cache) >= $this->maxEntries) {
            $firstKey = array_key_first($this->cache);
            if ($firstKey !== null) {
                unset($this->cache[$firstKey]);
            }
        }

        $expiresAt = $now + $this->ttlMs;
        if ($planKey !== null && $planKey !== '' && $planKey !== 'anonymous' && $rawExpiry !== null && $rawExpiry !== '') {
            $planExpiry = self::parseTimestampMs($rawExpiry);
            if ($planExpiry !== null && $planExpiry > $now) {
                $expiresAt = min($expiresAt, $planExpiry);
            }
        }

        $this->cache[$userId] = [
            'planKey' => $planKey,
            'expiresAt' => $expiresAt,
            'planExpiresAt' => $rawExpiry,
        ];

        return ['planKey' => $planKey, 'planExpiresAt' => $rawExpiry];
    }

    public function invalidateCachedPlanKey(string $userId): void
    {
        unset($this->cache[$userId]);
    }

    public function sweepExpiredPlanCacheEntries(): void
    {
        $now = $this->nowMs();
        foreach ($this->cache as $key => $entry) {
            if ($entry['expiresAt'] <= $now) {
                unset($this->cache[$key]);
            }
        }
    }

    /**
     * @param  array{limitType:string,category:string,currentLimit:int|float,resolveUpgradedLimit?:callable(mixed):(int|float|null),retryAfter?:int|float|null,message?:string|null}  $options
     * @return LimitErrorPayload
     */
    public function buildLimitError(array $options): array
    {
        $limitType = $options['limitType'];
        $category = $options['category'];
        $currentLimit = $options['currentLimit'];
        $resolveUpgradedLimit = $options['resolveUpgradedLimit'] ?? null;
        $retryAfter = $options['retryAfter'] ?? null;
        $message = $options['message'] ?? null;

        $registry = $this->getProvider();
        if (! is_callable([$registry, 'getNextCategory']) || ! is_callable([$registry, 'getAllTiers'])) {
            throw new LogicException('Entitlements provider does not implement TierRegistry methods.');
        }

        /** @var string|null $nextCategory */
        $nextCategory = $registry->getNextCategory($category);
        $requiresSignup = $category === 'anonymous';

        $upgradedLimit = null;
        if ($nextCategory !== null && $nextCategory !== '' && $resolveUpgradedLimit !== null) {
            /** @var list<Tier> $allTiers */
            $allTiers = $registry->getAllTiers();
            foreach ($allTiers as $tier) {
                if ($tier['category'] === $nextCategory) {
                    $value = $resolveUpgradedLimit($tier['limits']);
                    if (is_int($value) || is_float($value)) {
                        $upgradedLimit = $value;
                    }
                    break;
                }
            }
        }

        $localizedMessage = $message ?? ($requiresSignup
            ? $this->i18n->t(
                'entitlements.error.limitExceededSignup',
                ['limitType' => $limitType, 'currentLimit' => $currentLimit, 'currentTier' => $category],
                ['defaultValue' => 'Limit reached ({{currentLimit}}). Create a free account for more.'],
            )
            : $this->i18n->t(
                'entitlements.error.limitExceeded',
                ['limitType' => $limitType, 'currentLimit' => $currentLimit, 'currentTier' => $category],
                ['defaultValue' => 'Limit reached ({{currentLimit}}). Upgrade your plan for more.'],
            ));

        $payload = [
            'error' => $localizedMessage,
            'limitType' => $limitType,
            'currentLimit' => $currentLimit,
            'upgradedLimit' => $upgradedLimit,
            'currentTier' => $category,
            'upgradeTier' => $nextCategory,
            'requiresSignup' => $requiresSignup,
        ];

        if ($retryAfter !== null) {
            $payload['retryAfter'] = $retryAfter;
        }

        return $payload;
    }

    /** @return Tier */
    public function getEffectiveTier(Request $request): array
    {
        $registry = $this->getProvider();
        if (! is_callable([$registry, 'getDefaultTier']) || ! is_callable([$registry, 'findTier'])) {
            throw new LogicException('Entitlements provider does not implement TierRegistry methods.');
        }

        $userId = self::extractUserId($request);
        if ($userId === null) {
            /** @var Tier */
            return $registry->getDefaultTier();
        }

        $planKey = $this->getCachedPlanKey($userId);

        /** @var Tier */
        return $registry->findTier($planKey);
    }

    /** @return Closure(Request,Closure(Request):Response):Response */
    public function requireCategory(string ...$allowedCategories): Closure
    {
        return function (Request $request, Closure $next) use ($allowedCategories): Response {
            $userId = self::extractUserId($request);
            if ($userId === null) {
                return new JsonResponse($this->unauthorizedPayload(), 401);
            }

            $tier = $this->getEffectiveTier($request);
            if (! in_array($tier['category'], $allowedCategories, true)) {
                return new JsonResponse($this->buildLimitError([
                    'limitType' => 'category',
                    'category' => $tier['category'],
                    'currentLimit' => 0,
                ]), 403);
            }

            return $next($request);
        };
    }

    /** @return Closure(Request,Closure(Request):Response):Response */
    public function requireCategoryAtLeast(string $minCategory): Closure
    {
        return function (Request $request, Closure $next) use ($minCategory): Response {
            $userId = self::extractUserId($request);
            if ($userId === null) {
                return new JsonResponse($this->unauthorizedPayload(), 401);
            }

            $registry = $this->getProvider();
            if (! is_callable([$registry, 'getCategoryRank'])) {
                throw new LogicException('Entitlements provider does not implement getCategoryRank.');
            }

            /** @var int|null $minRank */
            $minRank = $registry->getCategoryRank($minCategory);
            $tier = $this->getEffectiveTier($request);
            /** @var int|null $userRank */
            $userRank = $registry->getCategoryRank($tier['category']);

            if ($minRank === null || $userRank === null || $userRank < $minRank) {
                return new JsonResponse($this->buildLimitError([
                    'limitType' => 'categoryAtLeast',
                    'category' => $tier['category'],
                    'currentLimit' => $userRank ?? 0,
                ]), 403);
            }

            return $next($request);
        };
    }

    /**
     * @param  array{limitType:string,getLimit:callable(mixed):(int|float),getCurrent:callable(string,Request):(int|float),status?:int}  $options
     * @return Closure(Request,Closure(Request):Response):Response
     */
    public function enforceLimit(array $options): Closure
    {
        $limitType = $options['limitType'];
        $getLimit = $options['getLimit'];
        $getCurrent = $options['getCurrent'];
        $status = $options['status'] ?? 403;

        return function (Request $request, Closure $next) use ($limitType, $getLimit, $getCurrent, $status): Response {
            $userId = self::extractUserId($request);
            if ($userId === null) {
                return new JsonResponse($this->unauthorizedPayload(), 401);
            }

            $tier = $this->getEffectiveTier($request);
            $limit = $getLimit($tier['limits']);
            $current = $getCurrent($userId, $request);

            if ($current >= $limit) {
                return new JsonResponse($this->buildLimitError([
                    'limitType' => $limitType,
                    'category' => $tier['category'],
                    'currentLimit' => $limit,
                    'resolveUpgradedLimit' => $getLimit,
                ]), $status);
            }

            return $next($request);
        };
    }

    /** @return array{error:string} */
    private function unauthorizedPayload(): array
    {
        return [
            'error' => $this->i18n->t('entitlements.error.unauthenticated', null, [
                'defaultValue' => 'Authentication required.',
            ]),
        ];
    }

    private static function extractUserId(Request $request): ?string
    {
        $session = $request->attributes->get('session');
        if (is_array($session) && isset($session['userId']) && is_string($session['userId']) && $session['userId'] !== '') {
            return $session['userId'];
        }
        $userId = $request->attributes->get('userId');
        if (is_string($userId) && $userId !== '') {
            return $userId;
        }

        return null;
    }

    private function nowMs(): int
    {
        return $this->clock !== null ? ($this->clock)() : (int) floor(microtime(true) * 1000);
    }

    private static function parseTimestampMs(string $value): ?int
    {
        if (trim($value) === '') {
            return null;
        }
        try {
            $dt = new DateTimeImmutable($value);
            $sec = (int) $dt->format('U');
            $ms = (int) $dt->format('v');

            return $sec * 1000 + $ms;
        } catch (Throwable) {
            return null;
        }
    }
}
