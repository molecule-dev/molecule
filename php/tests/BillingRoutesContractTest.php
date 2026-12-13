<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Request;
use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Middleware\BillingRoutes;
use Molecule\Middleware\BillingTiers;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class BillingRoutesContractTest extends TestCase
{
    public function test_billing_routes_contract(): void
    {
        $process = new Process(['node', __DIR__.'/published/billing-routes-contract.mjs']);
        $ref = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);

        // 1. Secrets & BillingTiers
        self::assertSame($ref['secrets'], BillingRoutes::secretDefinitions());
        self::assertSame($ref['tiersErrors'], [
            'empty' => $this->catchMessage(static fn () => BillingTiers::define([])),
            'duplicate' => $this->catchMessage(static fn () => BillingTiers::define([
                ['id' => 'free', 'name' => 'Free', 'features' => []],
                ['id' => 'free', 'name' => 'Dup', 'features' => []],
            ])),
        ]);

        $tiers = BillingTiers::define([
            ['id' => 'free', 'name' => 'Free', 'features' => ['5 projects'], 'priceMonthly' => 0, 'limits' => ['max' => 5]],
            [
                'id' => 'pro_monthly',
                'name' => 'Pro Monthly',
                'features' => ['Unlimited', 'Support'],
                'priceMonthly' => 1250,
                'stripePriceId' => 'price_pro_m',
                'limits' => ['max' => 100],
            ],
            [
                'id' => 'pro_yearly',
                'name' => 'Pro Yearly',
                'features' => ['Unlimited'],
                'priceYearly' => 12000,
                'stripePriceId' => 'price_pro_y',
            ],
        ]);

        self::assertSame($ref['tiers'], [
            'pricing' => $tiers->getPricingTiers(),
            'byId' => $tiers->getTierById('pro_monthly'),
            'missing' => $tiers->getTierById('nope'),
            'requireMissingErr' => $this->catchMessage(static fn () => $tiers->requireTier('nope')),
            'atLeast' => [
                $tiers->tierAtLeast('pro_yearly', 'pro_monthly'),
                $tiers->tierAtLeast('pro_monthly', 'pro_monthly'),
                $tiers->tierAtLeast('free', 'pro_monthly'),
                $tiers->tierAtLeast('unknown', 'free'),
            ],
        ]);

        // 2. Plans bridge + routes with bonded Stripe provider & datastore
        $bonds = new Bonds;
        $bonds->bond('logger', new class
        {
            public function warn(string $m, mixed ...$a): void {}

            public function error(string $m, mixed ...$a): void {}

            public function info(string $m, mixed ...$a): void {}

            public function debug(string $m, mixed ...$a): void {}
        });
        $registeredPlans = null;
        $bonds->bond('plans', new class($registeredPlans)
        {
            /** @param array<string,mixed>|null $registered */
            public function __construct(private ?array &$registered) {}

            /** @param array<string,mixed> $mapped */
            public function registerPlans(array $mapped): void
            {
                $this->registered = $mapped;
            }

            /** @return array<string,mixed>|null */
            public function findPlan(string $key): ?array
            {
                return $key === 'legacy_plus' ? ['title' => 'Legacy Plus', 'capabilities' => ['premium' => true]] : null;
            }
        });

        $users = [
            'user_free' => ['id' => 'user_free', 'planKey' => ''],
            'user_pro' => ['id' => 'user_pro', 'planKey' => 'pro_monthly', 'planExpiresAt' => '2099-01-01T00:00:00.000Z'],
            'user_expired' => ['id' => 'user_expired', 'planKey' => 'pro_monthly', 'planExpiresAt' => '2020-01-01T00:00:00.000Z'],
            'user_legacy' => ['id' => 'user_legacy', 'planKey' => 'legacy_plus'],
        ];
        $bonds->bond('datastore', new class($users)
        {
            /** @param array<string,array<string,mixed>> $users */
            public function __construct(private readonly array $users) {}

            /** @return array<string,mixed>|null */
            public function findById(string $table, string $id): ?array
            {
                return $table === 'users' ? ($this->users[$id] ?? null) : null;
            }
        });

        $portalReturnUrls = [];
        $checkoutMode = 'url';
        $cancelMode = 'ok';
        $configErr = new class('STRIPE_SECRET_KEY is not set.') extends RuntimeException
        {
            public int $statusCode = 503;

            public string $errorKey = 'config.notConfigured';
        };

        $provider = new class($checkoutMode, $cancelMode, $portalReturnUrls, $configErr)
        {
            public string $providerName = 'stripe';

            /** @param list<string> $portalReturnUrls */
            public function __construct(
                private string &$checkoutMode,
                private string &$cancelMode,
                private array &$portalReturnUrls,
                private readonly RuntimeException $configErr,
            ) {}

            /** @param array<string,mixed> $params
             * @return array<string,mixed> */
            public function updateSubscription(array $params): array
            {
                if ($this->checkoutMode === 'url') {
                    return ['updated' => false, 'checkoutUrl' => 'https://checkout.test/'.$params['newProductId']];
                }
                if ($this->checkoutMode === 'updated') {
                    return ['updated' => true, 'subscription' => ['autoRenews' => true]];
                }
                if ($this->checkoutMode === 'config') {
                    throw $this->configErr;
                }

                return ['updated' => false];
            }

            /** @param array<string,mixed> $params */
            public function cancelSubscription(array $params): bool
            {
                if ($this->cancelMode === 'ok') {
                    return true;
                }
                if ($this->cancelMode === 'false') {
                    return false;
                }
                if ($this->cancelMode === 'config') {
                    throw $this->configErr;
                }
                throw new RuntimeException('boom');
            }

            /** @param array<string,mixed> $params
             * @return array<string,mixed> */
            public function createPortalSession(array $params): array
            {
                $this->portalReturnUrls[] = $params['returnUrl'];

                return ['id' => 'bps_1', 'url' => 'https://portal.test?ret='.rawurlencode($params['returnUrl'])];
            }
        };
        $bonds->bond('payments', 'stripe', $provider);

        $routes = new BillingRoutes($bonds, ['tiers' => $tiers], ['APP_ORIGIN' => 'https://app.example.com']);
        self::assertSame(json_encode($ref['registeredPlans'], JSON_THROW_ON_ERROR), json_encode($registeredPlans, JSON_THROW_ON_ERROR));

        $hit = static function (BillingRoutes $r, string $action, ?array $body = null, ?string $userId = 'user_42'): array {
            $req = $body !== null
                ? Request::create('/billing/'.$action, 'POST', [], [], [], ['CONTENT_TYPE' => 'application/json'], json_encode($body, JSON_THROW_ON_ERROR))
                : Request::create('/billing/'.$action, 'GET');
            if ($userId !== null) {
                $req->attributes->set('session', ['userId' => $userId]);
            }
            $resp = match ($action) {
                'tiers' => $r->tiers(),
                'status' => $r->status($req),
                'checkout' => $r->checkout($req),
                'cancel' => $r->cancel($req),
                'portal' => $r->portal($req),
                default => throw new InvalidArgumentException("Unknown action {$action}"),
            };

            return [
                'status' => $resp->getStatusCode(),
                'body' => json_decode((string) $resp->getContent(), true, flags: JSON_THROW_ON_ERROR),
            ];
        };

        $actualRoutes = [
            'tiersPurchasable' => $hit($routes, 'tiers', null, null),
            'statusUnauth' => $hit($routes, 'status', null, null),
            'statusFree' => $hit($routes, 'status', null, 'user_free'),
            'statusPro' => $hit($routes, 'status', null, 'user_pro'),
            'statusExpired' => $hit($routes, 'status', null, 'user_expired'),
            'statusLegacyPlan' => $hit($routes, 'status', null, 'user_legacy'),
            'checkoutUnauth' => $hit($routes, 'checkout', ['priceId' => 'price_pro_m'], null),
            'checkoutMissingPrice' => $hit($routes, 'checkout', []),
            'checkoutUnknownPrice' => $hit($routes, 'checkout', ['priceId' => 'price_bad']),
            'checkoutUrl' => $hit($routes, 'checkout', ['priceId' => 'price_pro_m']),
        ];

        $checkoutMode = 'updated';
        $actualRoutes['checkoutUpdated'] = $hit($routes, 'checkout', ['priceId' => 'price_pro_y']);
        $checkoutMode = 'fail';
        $actualRoutes['checkoutFail'] = $hit($routes, 'checkout', ['priceId' => 'price_pro_m']);
        $checkoutMode = 'config';
        $actualRoutes['checkoutConfigErr'] = $hit($routes, 'checkout', ['priceId' => 'price_pro_m']);

        $actualRoutes['cancelOk'] = $hit($routes, 'cancel', []);
        $cancelMode = 'false';
        $actualRoutes['cancelFalse'] = $hit($routes, 'cancel', []);
        $cancelMode = 'config';
        $actualRoutes['cancelConfigErr'] = $hit($routes, 'cancel', []);

        $actualRoutes['portalSafePath'] = $hit($routes, 'portal', ['returnPath' => '/settings/billing']);
        $actualRoutes['portalProtocolRel'] = $hit($routes, 'portal', ['returnPath' => '//evil.com/phish']);
        $actualRoutes['portalEvilUrl'] = $hit($routes, 'portal', ['returnUrl' => 'https://evil.com/phish']);
        $actualRoutes['portalSameOriginUrl'] = $hit($routes, 'portal', ['returnUrl' => 'https://app.example.com/account']);

        self::assertSame($ref['routes'], $actualRoutes);
        self::assertSame($ref['portalReturnUrls'], $portalReturnUrls);

        // 3. Receipt-only provider
        $receiptRoutes = new BillingRoutes($bonds, [
            'tiers' => $tiers,
            'provider' => (object) ['providerName' => 'apple'],
        ], ['APP_ORIGIN' => 'https://app.example.com']);
        self::assertSame($ref['receiptProvider'], [
            'tiersNonPurchasable' => $hit($receiptRoutes, 'tiers', null, null),
            'checkoutUnavailable' => $hit($receiptRoutes, 'checkout', ['priceId' => 'price_pro_m']),
            'portalUnsupported' => $hit($receiptRoutes, 'portal', []),
        ]);
    }

    private function catchMessage(callable $fn): ?string
    {
        try {
            $fn();

            return null;
        } catch (InvalidArgumentException|RuntimeException $e) {
            return $e->getMessage();
        }
    }
}
