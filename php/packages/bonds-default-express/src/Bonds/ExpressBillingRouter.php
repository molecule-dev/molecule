<?php

declare(strict_types=1);

namespace Molecule\Bonds;

use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Server\ExpressResponse;
use Molecule\Server\ExpressRouter;

final class ExpressBillingRouter
{
    /**
     * @param  callable():list<array{key:string,name?:string,prices:list<array{stripePriceId?:?string,period?:string,price?:string}>}>  $getPricingTiers
     * @param  array<string,string>  $planKeys
     * @return array<string,array<string,mixed>>
     */
    public static function registerPlansFromTiers(callable $getPricingTiers, array $planKeys, ?Bonds $bonds = null): array
    {
        $derived = [];
        foreach ($getPricingTiers() as $tier) {
            foreach ($tier['prices'] as $price) {
                $priceId = $price['stripePriceId'] ?? null;
                if (! is_string($priceId) || $priceId === '') {
                    continue;
                }
                $period = ($price['period'] ?? null) === 'year' ? 'year' : 'month';
                $planKeysKey = $tier['key'].($period === 'year' ? 'Yearly' : 'Monthly');
                $planKey = $planKeys[$planKeysKey] ?? null;
                if (! is_string($planKey) || $planKey === '') {
                    $bonds?->getLogger()->warn(
                        "billing: no planKeys entry \"{$planKeysKey}\" for tier \"{$tier['key']}\" ({$period}) — its Stripe price {$priceId} cannot grant a plan"
                    );

                    continue;
                }
                $derived[$planKey] = [
                    'planKey' => $planKey,
                    'platformKey' => 'stripe',
                    'platformProductId' => '',
                    'platformPriceIds' => [$priceId],
                    'alias' => $period === 'year' ? 'yearly' : 'monthly',
                    'period' => $period,
                    'price' => $price['price'] ?? '',
                    'autoRenews' => true,
                    'title' => $tier['name'] ?? $tier['key'],
                    'titleKey' => '',
                    'description' => $tier['name'] ?? $tier['key'],
                    'descriptionKey' => '',
                    'capabilities' => ['premium' => true],
                ];
            }
        }
        if ($derived !== [] && $bonds !== null) {
            /** @var array<string,array<string,mixed>> $existing */
            $existing = is_array($bonds->get('billing:plans')) ? $bonds->get('billing:plans') : [];
            $bonds->bond('billing:plans', array_merge($existing, $derived));
        }

        return $derived;
    }

    /**
     * @param  array{
     *   getPricingTiers:callable():list<array{key:string,name?:string,prices:list<array{stripePriceId?:?string,period?:string,price?:string}>}>,
     *   planKeys:array<string,string>,
     *   getEffectiveTier?:callable(ExpressResponse):array{planKey:string,category:string,name:string,limits:mixed}
     * }  $opts
     */
    public static function createBillingRouter(array $opts, Bonds $bonds): ExpressRouter
    {
        $router = new ExpressRouter;
        $getPricingTiers = $opts['getPricingTiers'];
        $planKeys = $opts['planKeys'];
        self::registerPlansFromTiers($getPricingTiers, $planKeys, $bonds);

        $validPriceIds = static function () use ($getPricingTiers): array {
            $ids = [];
            foreach ($getPricingTiers() as $tier) {
                foreach ($tier['prices'] as $price) {
                    if (! empty($price['stripePriceId'])) {
                        $ids[(string) $price['stripePriceId']] = true;
                    }
                }
            }

            return $ids;
        };

        $router->post('/checkout', static function (Request $req, ExpressResponse $res) use ($getPricingTiers, $planKeys, $validPriceIds, $bonds): void {
            self::registerPlansFromTiers($getPricingTiers, $planKeys, $bonds);
            $rawBody = $req->attributes->get('body');
            $body = is_object($rawBody) ? (array) $rawBody : (is_array($rawBody) ? $rawBody : $req->request->all());
            $priceId = $body['priceId'] ?? null;
            if (! is_string($priceId) || $priceId === '') {
                $res->status(400)->json([
                    'error' => 'Validation failed',
                    'errors' => [['field' => 'priceId', 'message' => 'Required', 'code' => 'invalid_type']],
                ]);

                return;
            }
            $userId = ExpressHandlers::getUserId($res);
            if ($userId === null) {
                $res->status(401)->json(['error' => 'Unauthorized']);

                return;
            }
            if (! isset($validPriceIds()[$priceId])) {
                $res->status(400)->json(['error' => "Unknown priceId \"{$priceId}\"."]);

                return;
            }
            $provider = $bonds->get('payments', 'stripe');
            if (! is_object($provider) || ! method_exists($provider, 'updateSubscription')) {
                $res->status(503)->json(['error' => 'Billing provider unavailable. Try again later.']);

                return;
            }
            /** @var array<string,mixed> $result */
            $result = $provider->updateSubscription(['userId' => $userId, 'newProductId' => $priceId]);
            if (! empty($result['checkoutUrl'])) {
                $res->json(['checkoutUrl' => $result['checkoutUrl']]);

                return;
            }
            if (! empty($result['updated'])) {
                $res->json(['updated' => true, 'subscription' => $result['subscription'] ?? null]);

                return;
            }
            $res->status(502)->json(['error' => 'Could not start checkout. Try again later.']);
        });

        $router->post('/cancel', static function (Request $req, ExpressResponse $res) use ($bonds): void {
            $userId = ExpressHandlers::getUserId($res);
            if ($userId === null) {
                $res->status(401)->json(['error' => 'Unauthorized']);

                return;
            }
            $provider = $bonds->get('payments', 'stripe');
            if (! is_object($provider) || ! method_exists($provider, 'cancelSubscription')) {
                $res->status(503)->json(['error' => 'Billing provider unavailable. Try again later.']);

                return;
            }
            $ok = (bool) $provider->cancelSubscription(['userId' => $userId]);
            if (! $ok) {
                $res->status(400)->json(['error' => 'No active subscription to cancel.']);

                return;
            }
            $res->json(['canceled' => true]);
        });

        $router->get('/status', static function (Request $req, ExpressResponse $res) use ($opts, $planKeys): void {
            $userId = ExpressHandlers::getUserId($res);
            if ($userId === null) {
                $res->status(401)->json(['error' => 'Unauthorized']);

                return;
            }
            $freePlan = $planKeys['free'] ?? 'free';
            $tier = isset($opts['getEffectiveTier'])
                ? ($opts['getEffectiveTier'])($res)
                : ['planKey' => $freePlan, 'category' => 'free', 'name' => 'Free', 'limits' => []];
            $res->json([
                'planKey' => $tier['planKey'],
                'category' => $tier['category'],
                'name' => $tier['name'],
                'limits' => $tier['limits'],
                'isFree' => $tier['planKey'] === $freePlan,
            ]);
        });

        $router->get('/tiers', static function (Request $req, ExpressResponse $res) use ($getPricingTiers): void {
            $res->json(['data' => $getPricingTiers()]);
        });

        return $router;
    }
}
