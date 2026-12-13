<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use DateTimeImmutable;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Routing\Router;
use Molecule\Bonds;
use Molecule\Core\Payments;
use stdClass;
use Throwable;

/**
 * @phpstan-import-type TierDef from BillingTiers
 */
final readonly class BillingRoutes
{
    private const string DEFAULT_PROVIDER_NAME = 'stripe';

    private BillingTiers $tiers;

    /**
     * @param  array{
     *   tiers:BillingTiers,
     *   provider?:object,
     *   providerName?:string,
     *   resolveUserId?:Closure(Request):?string,
     *   getPricingTiers?:Closure():list<array<string,mixed>>,
     *   formatPrice?:Closure(int|float,'month'|'year'):string,
     *   resolveStatus?:Closure(string,Request):(?array<string,mixed>)
     * }  $options
     * @param  array<string,string>|null  $environment
     */
    public function __construct(
        private Bonds $bonds,
        private array $options,
        private ?array $environment = null,
    ) {
        $this->tiers = $options['tiers'];
        $this->registerPlansBridge();
        $this->warnUnpricedPaidTiers();
    }

    /** @return list<array{key:string,description:string,helpUrl:string,required:bool,example:string}> */
    public static function secretDefinitions(): array
    {
        return [
            [
                'key' => 'STRIPE_SECRET_KEY',
                'description' => "Stripe secret key \u{2014} Stripe Dashboard \u{2192} Developers \u{2192} API keys; use the sk_test_ key in test mode, sk_live_ in production.",
                'helpUrl' => 'https://dashboard.stripe.com/apikeys',
                'required' => true,
                'example' => 'sk_test_...',
            ],
        ];
    }

    public function mount(Router $router, string $prefix = ''): void
    {
        $base = rtrim($prefix, '/');
        $router->get($base.'/tiers', $this->tiers(...));
        $router->get($base.'/status', $this->status(...));
        $router->post($base.'/checkout', $this->checkout(...));
        $router->post($base.'/cancel', $this->cancel(...));
        $router->post($base.'/portal', $this->portal(...));
    }

    public function tiers(): JsonResponse
    {
        $resolved = $this->resolveProvider();
        $purchasable = $resolved !== null && is_callable([$resolved['provider'], 'updateSubscription']);

        if (isset($this->options['getPricingTiers'])) {
            $data = ($this->options['getPricingTiers'])();
            if (! $purchasable) {
                $data = array_map(static function (array $entry): array {
                    $prices = [];
                    foreach ($entry['prices'] ?? [] as $price) {
                        if (is_array($price)) {
                            $price['stripePriceId'] = null;
                            $prices[] = $price;
                        }
                    }
                    $entry['prices'] = $prices;

                    return $entry;
                }, $data);
            }

            return new JsonResponse(['data' => $data], 200);
        }

        $formatPrice = $this->options['formatPrice'] ?? self::defaultFormatPrice(...);
        $data = [];
        foreach ($this->tiers->getPricingTiers() as $tier) {
            $data[] = self::tierDefToPricingEntry($tier, $formatPrice, $purchasable);
        }

        return new JsonResponse(['data' => $data], 200);
    }

    public function status(Request $request): JsonResponse
    {
        $userId = $this->resolveUserId($request);
        if ($userId === null || $userId === '') {
            return self::errorResponse(401, 'auth.unauthorized', 'Authentication required.');
        }

        if (isset($this->options['resolveStatus'])) {
            try {
                $status = ($this->options['resolveStatus'])($userId, $request);
                if ($status !== null) {
                    return new JsonResponse($status, 200);
                }
            } catch (Throwable $error) {
                $this->bonds->getLogger()->warn('billing.status: resolveStatus failed', ['error' => $error]);

                return self::errorResponse(502, 'billing.statusFailed', 'Could not load billing status. Try again later.');
            }
        }

        try {
            return new JsonResponse($this->userStatus($userId), 200);
        } catch (Throwable $error) {
            $this->bonds->getLogger()->warn('billing.status: reading the user plan failed', ['error' => $error, 'userId' => $userId]);

            return self::errorResponse(502, 'billing.statusFailed', 'Could not load billing status. Try again later.');
        }
    }

    public function checkout(Request $request): JsonResponse
    {
        $userId = $this->resolveUserId($request);
        if ($userId === null || $userId === '') {
            return self::errorResponse(401, 'auth.unauthorized', 'Authentication required.');
        }

        $body = $this->body($request);
        $priceId = is_string($body['priceId'] ?? null) ? $body['priceId'] : '';
        if ($priceId === '') {
            return self::errorResponse(400, 'billing.invalidPriceId', 'Body must include a non-empty priceId.');
        }

        if (! in_array($priceId, $this->validPriceIds(), true)) {
            return self::errorResponse(400, 'billing.unknownPriceId', "Unknown priceId \"{$priceId}\".");
        }

        $provider = $this->resolveProvider()['provider'] ?? null;
        if ($provider === null || ! is_callable([$provider, 'updateSubscription'])) {
            return self::errorResponse(503, 'billing.providerUnavailable', 'Billing provider unavailable. Try again later.');
        }

        try {
            /** @var array<string,mixed> $result */
            $result = $provider->updateSubscription(['userId' => $userId, 'newProductId' => $priceId]);
            if (! empty($result['checkoutUrl'])) {
                return new JsonResponse(['checkoutUrl' => $result['checkoutUrl']], 200);
            }
            if (! empty($result['updated'])) {
                $payload = ['updated' => true];
                if (array_key_exists('subscription', $result)) {
                    $payload['subscription'] = $result['subscription'];
                }

                return new JsonResponse($payload, 200);
            }

            return self::errorResponse(502, 'billing.checkoutFailed', 'Could not start checkout. Try again later.');
        } catch (Throwable $error) {
            if ($config = $this->configErrorResponse($error)) {
                return $config;
            }
            $this->bonds->getLogger()->warn('billing.checkout: provider.updateSubscription failed', ['error' => $error]);

            return self::errorResponse(502, 'billing.checkoutFailed', 'Could not start checkout. Try again later.');
        }
    }

    public function cancel(Request $request): JsonResponse
    {
        $userId = $this->resolveUserId($request);
        if ($userId === null || $userId === '') {
            return self::errorResponse(401, 'auth.unauthorized', 'Authentication required.');
        }

        $provider = $this->resolveProvider()['provider'] ?? null;
        if ($provider === null || ! is_callable([$provider, 'cancelSubscription'])) {
            return self::errorResponse(503, 'billing.providerUnavailable', 'Billing provider unavailable. Try again later.');
        }

        try {
            $ok = (bool) $provider->cancelSubscription(['userId' => $userId]);
            if (! $ok) {
                return self::errorResponse(400, 'billing.cancelFailed', 'No active subscription to cancel.');
            }

            return new JsonResponse(['canceled' => true], 200);
        } catch (Throwable $error) {
            if ($config = $this->configErrorResponse($error)) {
                return $config;
            }
            $this->bonds->getLogger()->warn('billing.cancel: provider.cancelSubscription failed', ['error' => $error]);

            return self::errorResponse(502, 'billing.cancelFailed', 'No active subscription to cancel.');
        }
    }

    public function portal(Request $request): JsonResponse
    {
        $userId = $this->resolveUserId($request);
        if ($userId === null || $userId === '') {
            return self::errorResponse(401, 'auth.unauthorized', 'Authentication required.');
        }

        $provider = $this->resolveProvider()['provider'] ?? null;
        if ($provider === null) {
            return self::errorResponse(503, 'billing.providerUnavailable', 'Billing provider unavailable. Try again later.');
        }
        if (! is_callable([$provider, 'createPortalSession'])) {
            return self::errorResponse(
                501,
                'billing.portalNotSupported',
                'The configured billing provider does not support customer-portal sessions.',
            );
        }

        $body = $this->body($request);
        $apiPort = (int) $this->env('PORT') ?: 4000;
        $configuredOrigin = $this->env('APP_ORIGIN') ?: $this->env('ORIGIN');
        $appOrigin = rtrim($configuredOrigin ?: 'http://localhost:'.($apiPort - 1000), '/');

        if (is_string($body['returnPath'] ?? null)) {
            $path = $body['returnPath'];
        } elseif (is_string($body['returnUrl'] ?? null) && str_starts_with($body['returnUrl'], $appOrigin.'/')) {
            $path = substr($body['returnUrl'], strlen($appOrigin));
        } else {
            $path = '';
        }

        $safePath = str_starts_with($path, '/') && ! str_starts_with($path, '//') && ! str_contains($path, '\\')
            ? $path
            : '';
        $returnUrl = $appOrigin.$safePath;

        try {
            /** @var array<string,mixed>|null $session */
            $session = $provider->createPortalSession(['userId' => $userId, 'returnUrl' => $returnUrl]);
            if (! is_array($session) || empty($session['url'])) {
                return self::errorResponse(502, 'billing.portalFailed', 'Could not create customer-portal session. Try again later.');
            }

            return new JsonResponse(['url' => $session['url']], 200);
        } catch (Throwable $error) {
            if ($config = $this->configErrorResponse($error)) {
                return $config;
            }
            $this->bonds->getLogger()->warn('billing.portal: provider.createPortalSession failed', ['error' => $error]);

            return self::errorResponse(502, 'billing.portalFailed', 'Could not create customer-portal session. Try again later.');
        }
    }

    private function registerPlansBridge(): void
    {
        $plansBond = $this->bonds->get('plans');
        if (! is_object($plansBond) || ! is_callable([$plansBond, 'registerPlans'])) {
            return;
        }
        $providerName = $this->resolveProvider()['name'] ?? self::DEFAULT_PROVIDER_NAME;
        $mapped = [];
        foreach ($this->tiers->getPricingTiers() as $tier) {
            $priceId = $tier['stripePriceId'] ?? null;
            if (! is_string($priceId) || $priceId === '') {
                continue;
            }
            $cents = $tier['priceMonthly'] ?? $tier['priceYearly'] ?? 0;
            $hasYearlyOnly = ! empty($tier['priceYearly']) && empty($tier['priceMonthly']);
            $mapped[$tier['id']] = [
                'planKey' => $tier['id'],
                'platformKey' => $providerName,
                'platformProductId' => $priceId,
                'platformPriceIds' => [$priceId],
                'alias' => $tier['id'],
                'period' => $hasYearlyOnly ? 'year' : 'month',
                'price' => '$'.($cents / 100),
                'autoRenews' => $cents > 0,
                'title' => $tier['name'],
                'description' => implode(', ', $tier['features']),
                'capabilities' => ['premium' => $cents > 0],
            ];
        }
        try {
            $plansBond->registerPlans($mapped);
        } catch (Throwable $error) {
            $this->bonds->getLogger()->warn('billing-routes: failed to register tiers into the plans bond', ['error' => $error]);
        }
    }

    private function warnUnpricedPaidTiers(): void
    {
        if (isset($this->options['getPricingTiers'])) {
            return;
        }
        $declared = $this->tiers->getPricingTiers();
        $paid = array_values(array_filter($declared, static fn (array $t): bool => ! self::isFreeTier($t)));
        $unpriced = array_values(array_filter($paid, static fn (array $t): bool => empty($t['stripePriceId'])));
        if ($unpriced !== [] && count($unpriced) === count($paid)) {
            $ids = implode(', ', array_column($unpriced, 'id'));
            $this->bonds->getLogger()->warn(
                "billing-routes: no paid tier has a stripePriceId ({$ids}), "
                .'so GET /tiers offers nothing to buy and checkout refuses every price. Set each paid '
                ."tier's stripePriceId (a scaffold's src/billing-tiers.ts reads them from STRIPE_PRICE_* env vars).",
            );
        }
    }

    /** @return array{name:string,provider:object}|null */
    private function resolveProvider(): ?array
    {
        if (isset($this->options['provider'])) {
            return [
                'name' => $this->options['providerName'] ?? self::DEFAULT_PROVIDER_NAME,
                'provider' => $this->options['provider'],
            ];
        }
        if (isset($this->options['providerName']) && $this->options['providerName'] !== '') {
            $named = $this->bonds->get('payments', $this->options['providerName']);

            return is_object($named) ? ['name' => $this->options['providerName'], 'provider' => $named] : null;
        }

        $bonded = [];
        foreach ($this->bonds->getAll('payments') as $name => $provider) {
            if (is_object($provider)) {
                $bonded[] = ['name' => $name, 'provider' => $provider];
            }
        }
        $checkout = array_values(array_filter(
            $bonded,
            static fn (array $entry): bool => is_callable([$entry['provider'], 'updateSubscription']),
        ));

        return self::pickPreferred($checkout) ?? self::pickPreferred($bonded);
    }

    /**
     * @param  list<array{name:string,provider:object}>  $entries
     * @return array{name:string,provider:object}|null
     */
    private static function pickPreferred(array $entries): ?array
    {
        if (count($entries) === 1) {
            return $entries[0];
        }
        foreach ($entries as $entry) {
            if ($entry['name'] === self::DEFAULT_PROVIDER_NAME) {
                return $entry;
            }
        }

        return null;
    }

    /** @return list<string> */
    private function validPriceIds(): array
    {
        $ids = [];
        foreach ($this->tiers->getPricingTiers() as $tier) {
            $priceId = $tier['stripePriceId'] ?? null;
            if (is_string($priceId) && $priceId !== '') {
                $ids[] = $priceId;
            }
        }

        return $ids;
    }

    private function resolveUserId(Request $request): ?string
    {
        if (isset($this->options['resolveUserId'])) {
            return ($this->options['resolveUserId'])($request);
        }
        $session = $request->attributes->get('session');
        if (is_array($session) && is_string($session['userId'] ?? null) && $session['userId'] !== '') {
            return $session['userId'];
        }
        $userId = $request->attributes->get('userId');

        return is_string($userId) && $userId !== '' ? $userId : null;
    }

    /** @return array<string,mixed> */
    private function userStatus(string $userId): array
    {
        $store = $this->bonds->get('datastore');
        if (! is_object($store) || ! is_callable([$store, 'findById'])) {
            return $this->tierSnapshot(null);
        }

        /** @var array<string,mixed>|null $user */
        $user = $store->findById('users', $userId);
        $planKey = is_string($user['planKey'] ?? null) ? $user['planKey'] : '';
        $expiresAt = $user['planExpiresAt'] ?? null;
        $expired = false;
        if ($expiresAt !== null && is_scalar($expiresAt)) {
            $ts = self::parseTimestampMs((string) $expiresAt);
            if ($ts !== null && $ts < (int) floor(microtime(true) * 1000)) {
                $expired = true;
            }
        }
        if ($planKey === '' || $expired) {
            return $this->tierSnapshot(null);
        }

        $tier = $this->tiers->getTierById($planKey);
        if ($tier !== null) {
            return $this->tierSnapshot($tier);
        }

        $plans = $this->bonds->get('plans');
        /** @var array<string,mixed>|null $plan */
        $plan = is_object($plans) && is_callable([$plans, 'findPlan']) ? $plans->findPlan($planKey) : null;
        if (! is_array($plan)) {
            return $this->tierSnapshot(null);
        }

        $free = empty($plan['capabilities']['premium']);

        return [
            'planKey' => $planKey,
            'category' => $free ? 'free' : $planKey,
            'name' => is_string($plan['title'] ?? null) ? $plan['title'] : $planKey,
            'limits' => new stdClass,
            'isFree' => $free,
        ];
    }

    /**
     * @param  TierDef|null  $tier
     * @return array<string,mixed>
     */
    private function tierSnapshot(?array $tier): array
    {
        $shown = $tier ?? ($this->tiers->getPricingTiers()[0] ?? null);
        $free = self::isFreeTier($shown);
        $limits = $shown['limits'] ?? [];

        return [
            'planKey' => $shown['id'] ?? 'free',
            'category' => $free ? 'free' : ($shown['id'] ?? 'paid'),
            'name' => $shown['name'] ?? 'Free',
            'limits' => $limits === [] ? new stdClass : $limits,
            'isFree' => $free,
        ];
    }

    /** @param TierDef|null $tier */
    private static function isFreeTier(?array $tier): bool
    {
        return ! (($tier['priceMonthly'] ?? 0) > 0 || ($tier['priceYearly'] ?? 0) > 0);
    }

    /**
     * @param  TierDef  $tier
     * @param  Closure(int|float,'month'|'year'):string  $formatPrice
     * @return array<string,mixed>
     */
    private static function tierDefToPricingEntry(array $tier, Closure $formatPrice, bool $purchasable): array
    {
        $period = isset($tier['priceYearly']) && ! isset($tier['priceMonthly']) ? 'year' : 'month';
        $amountMinor = $period === 'year' ? $tier['priceYearly'] : ($tier['priceMonthly'] ?? 0);
        $limits = $tier['limits'] ?? [];

        return [
            'key' => $tier['id'],
            'name' => $tier['name'],
            'prices' => [
                [
                    'period' => $period,
                    'price' => $formatPrice($amountMinor, $period),
                    'stripePriceId' => $purchasable ? ($tier['stripePriceId'] ?? null) : null,
                ],
            ],
            'limits' => $limits === [] ? new stdClass : $limits,
        ];
    }

    /** @param 'month'|'year' $period */
    private static function defaultFormatPrice(int|float $amountMinor, string $period): string
    {
        $major = $amountMinor / 100;
        $amount = floor((float) $major) === (float) $major
            ? '$'.(int) $major
            : '$'.number_format((float) $major, 2, '.', '');
        if ($amountMinor == 0) {
            return $amount;
        }

        return $period === 'year' ? "{$amount}/yr" : "{$amount}/mo";
    }

    private function configErrorResponse(Throwable $error): ?JsonResponse
    {
        if (! Payments::isConfigNotConfiguredError($error)) {
            return null;
        }
        $fields = get_object_vars($error);
        $statusCode = (int) $fields['statusCode'];
        $errorKey = (string) $fields['errorKey'];
        $this->bonds->getLogger()->warn($error->getMessage(), ['errorKey' => $errorKey]);

        return self::errorResponse($statusCode, $errorKey, $error->getMessage());
    }

    private static function errorResponse(int $status, string $code, string $message): JsonResponse
    {
        return new JsonResponse(['code' => $code, 'message' => $message], $status);
    }

    /** @return array<string,mixed> */
    private function body(Request $request): array
    {
        $content = $request->getContent();
        if ($content !== '' && $request->isJson()) {
            try {
                $decoded = json_decode($content, true, flags: JSON_THROW_ON_ERROR);
                if (is_array($decoded)) {
                    return $decoded;
                }
            } catch (Throwable) {
                // Fall back to request bag.
            }
        }

        return $request->request->all();
    }

    private function env(string $key): string
    {
        if ($this->environment !== null) {
            return $this->environment[$key] ?? '';
        }

        return $_ENV[$key] ?? (getenv($key) ?: '');
    }

    private static function parseTimestampMs(string $value): ?int
    {
        if (trim($value) === '') {
            return null;
        }
        try {
            $dt = new DateTimeImmutable($value);

            return ((int) $dt->format('U')) * 1000 + (int) $dt->format('v');
        } catch (Throwable) {
            return null;
        }
    }
}
