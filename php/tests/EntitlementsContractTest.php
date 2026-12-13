<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use LogicException;
use Molecule\Bonds;
use Molecule\Core\Entitlements;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Process\Process;

final class EntitlementsContractTest extends TestCase
{
    public function test_entitlements_contract(): void
    {
        $process = new Process(['node', __DIR__.'/published/entitlements-contract.mjs']);
        $ref = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);

        $bonds = new Bonds;
        $entitlements = new Entitlements($bonds);

        // 1. Unbonded errors
        self::assertSame($ref['initialHasProvider'], $entitlements->hasProvider());
        self::assertSame($ref['missingProviderError'], $this->catchMessage(fn () => $entitlements->getProvider()));
        self::assertSame($ref['unbondedValidate'], $this->catchMessage(fn () => $bonds->validateBonds()));

        // 2. defineTiers validation errors
        self::assertSame($ref['missingDefaultErr'], $this->catchMessage(fn () => $entitlements->defineTiers([
            'tiers' => ['free' => ['planKey' => 'free', 'category' => 'free', 'name' => 'Free', 'limits' => ['maxPosts' => 5]]],
            'defaultPlanKey' => 'missing',
            'categoryOrder' => ['free'],
        ])));
        self::assertSame($ref['missingCategoryErr'], $this->catchMessage(fn () => $entitlements->defineTiers([
            'tiers' => [
                'free' => ['planKey' => 'free', 'category' => 'free', 'name' => 'Free', 'limits' => ['maxPosts' => 5]],
                'pro' => ['planKey' => 'pro', 'category' => 'enterprise', 'name' => 'Pro', 'limits' => ['maxPosts' => 100]],
            ],
            'defaultPlanKey' => 'free',
            'categoryOrder' => ['free'],
        ])));

        $registry = $entitlements->defineTiers([
            'tiers' => [
                'anonymous' => ['planKey' => 'anonymous', 'category' => 'anonymous', 'name' => 'Guest', 'limits' => ['maxPosts' => 1]],
                'free' => ['planKey' => 'free', 'category' => 'free', 'name' => 'Free', 'limits' => ['maxPosts' => 5]],
                'proMonthly' => ['planKey' => 'proMonthly', 'category' => 'pro', 'name' => 'Pro', 'limits' => ['maxPosts' => 100]],
                'teamMonthly' => ['planKey' => 'teamMonthly', 'category' => 'team', 'name' => 'Team', 'limits' => ['maxPosts' => 1000]],
            ],
            'defaultPlanKey' => 'free',
            'categoryOrder' => ['anonymous', 'free', 'pro', 'team'],
        ]);
        $entitlements->setProvider($registry);
        $bonds->validateBonds();

        self::assertSame($ref['registry'], [
            'hasProvider' => $entitlements->hasProvider(),
            'defaultTier' => $registry->getDefaultTier(),
            'allTiers' => $registry->getAllTiers(),
            'findNull' => $registry->findTier(null),
            'findUnknown' => $registry->findTier('nonexistent'),
            'findPro' => $registry->findTier('proMonthly'),
            'ranks' => [
                'anonymous' => $registry->getCategoryRank('anonymous'),
                'pro' => $registry->getCategoryRank('pro'),
                'missing' => $registry->getCategoryRank('unknown'),
            ],
            'next' => [
                'anonymous' => $registry->getNextCategory('anonymous'),
                'free' => $registry->getNextCategory('free'),
                'team' => $registry->getNextCategory('team'),
                'missing' => $registry->getNextCategory('unknown'),
            ],
        ]);

        // 3. buildLimitError cases
        self::assertSame($ref['limitErrors'], [
            'anon' => $entitlements->buildLimitError([
                'limitType' => 'maxPosts',
                'category' => 'anonymous',
                'currentLimit' => 1,
                'resolveUpgradedLimit' => static fn (array $l): int => $l['maxPosts'],
            ]),
            'freeWithRetry' => $entitlements->buildLimitError([
                'limitType' => 'maxPosts',
                'category' => 'free',
                'currentLimit' => 5,
                'resolveUpgradedLimit' => static fn (array $l): int => $l['maxPosts'],
                'retryAfter' => 60,
            ]),
            'teamTopCustomMsg' => $entitlements->buildLimitError([
                'limitType' => 'maxPosts',
                'category' => 'team',
                'currentLimit' => 1000,
                'resolveUpgradedLimit' => static fn (array $l): int => $l['maxPosts'],
                'message' => 'Custom ceiling hit.',
            ]),
        ]);

        // 4. Plan cache behavior
        $users = [
            'u_anon' => ['id' => 'u_anon', 'isAnonymous' => true, 'planKey' => 'proMonthly'],
            'u_pro' => ['id' => 'u_pro', 'planKey' => 'proMonthly', 'planExpiresAt' => '2099-01-01T00:00:00.000Z'],
            'u_expired' => ['id' => 'u_expired', 'planKey' => 'proMonthly', 'planExpiresAt' => '2020-01-01T00:00:00.000Z'],
            'u_free' => ['id' => 'u_free', 'planKey' => null],
            'u_iap' => ['id' => 'u_iap', 'planKey' => 'appleMonthly', 'planExpiresAt' => null],
        ];
        $dbCalls = 0;
        $bonds->bond('datastore', new class($users, $dbCalls)
        {
            /** @param array<string,array<string,mixed>> $users */
            public function __construct(private readonly array $users, private int &$calls) {}

            /** @return array<string,mixed>|null */
            public function findById(string $table, string $id): ?array
            {
                $this->calls++;

                return $table === 'users' ? ($this->users[$id] ?? null) : null;
            }
        });

        $entitlements->clearPlanCache();
        $entitlements->configurePlanCache([
            'ttlMs' => 60_000,
            'maxEntries' => 3,
            'effectivePlanKeyResolver' => static fn (?string $planKey, ?string $planExpiresAt, string $userId): ?string => $planKey !== null && str_starts_with($planKey, 'apple') && $planExpiresAt === null ? null : $planKey,
        ]);

        $sAnon = $entitlements->getCachedPlanState('u_anon');
        $sPro1 = $entitlements->getCachedPlanState('u_pro');
        $sPro2 = $entitlements->getCachedPlanKey('u_pro');
        $sExpired = $entitlements->getCachedPlanState('u_expired');
        $sizeAt3 = $entitlements->planCacheSize();
        $sIap = $entitlements->getCachedPlanState('u_iap');
        $sizeAfterEvict = $entitlements->planCacheSize();
        $entitlements->invalidateCachedPlanKey('u_pro');
        $sizeAfterInvalidate = $entitlements->planCacheSize();
        $entitlements->sweepExpiredPlanCacheEntries();

        self::assertSame($ref['cache'], [
            'sAnon' => $sAnon,
            'sPro1' => $sPro1,
            'sPro2' => $sPro2,
            'sExpired' => $sExpired,
            'sIap' => $sIap,
            'dbCalls' => $dbCalls,
            'sizeAt3' => $sizeAt3,
            'sizeAfterEvict' => $sizeAfterEvict,
            'sizeAfterInvalidate' => $sizeAfterInvalidate,
        ]);

        // 5. Middleware behavior
        $runMw = static function (\Closure $mw, ?string $userId): array {
            $request = Request::create('/posts', 'POST');
            if ($userId !== null) {
                $request->attributes->set('session', ['userId' => $userId]);
            }
            $nextCalled = false;
            $response = $mw($request, static function () use (&$nextCalled): Response {
                $nextCalled = true;

                return new JsonResponse(['ok' => true], 200);
            });

            return [
                'status' => $nextCalled ? null : $response->getStatusCode(),
                'json' => $nextCalled ? null : json_decode((string) $response->getContent(), true, flags: JSON_THROW_ON_ERROR),
                'nextCalled' => $nextCalled,
            ];
        };

        self::assertSame($ref['middleware'], [
            'catUnauth' => $runMw($entitlements->requireCategory('pro'), null),
            'catDenied' => $runMw($entitlements->requireCategory('pro', 'team'), 'u_free'),
            'catAllowed' => $runMw($entitlements->requireCategory('pro', 'team'), 'u_pro'),
            'atLeastDenied' => $runMw($entitlements->requireCategoryAtLeast('pro'), 'u_expired'),
            'atLeastAllowed' => $runMw($entitlements->requireCategoryAtLeast('pro'), 'u_pro'),
            'atLeastUnknown' => $runMw($entitlements->requireCategoryAtLeast('nonexistent'), 'u_pro'),
            'limitUnauth' => $runMw(
                $entitlements->enforceLimit(['limitType' => 'maxPosts', 'getLimit' => static fn (array $l): int => $l['maxPosts'], 'getCurrent' => static fn (): int => 0]),
                null,
            ),
            'limitAllowed' => $runMw(
                $entitlements->enforceLimit(['limitType' => 'maxPosts', 'getLimit' => static fn (array $l): int => $l['maxPosts'], 'getCurrent' => static fn (): int => 4]),
                'u_free',
            ),
            'limitBlockedDefault' => $runMw(
                $entitlements->enforceLimit(['limitType' => 'maxPosts', 'getLimit' => static fn (array $l): int => $l['maxPosts'], 'getCurrent' => static fn (): int => 5]),
                'u_free',
            ),
            'limitBlocked429' => $runMw(
                $entitlements->enforceLimit([
                    'limitType' => 'maxPosts',
                    'getLimit' => static fn (array $l): int => $l['maxPosts'],
                    'getCurrent' => static fn (): int => 1,
                    'status' => 429,
                ]),
                'u_anon',
            ),
        ]);
    }

    private function catchMessage(callable $fn): ?string
    {
        try {
            $fn();

            return null;
        } catch (LogicException|RuntimeException $e) {
            return $e->getMessage();
        }
    }
}
