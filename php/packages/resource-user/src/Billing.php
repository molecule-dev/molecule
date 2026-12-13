<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Molecule\Catalogs\Locales;
use Molecule\Core\Payments;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

final readonly class Billing
{
    public function __construct(private Bonds $bonds, private Payments $payments) {}

    private function error(string $code, int $status = 400, string $provider = ''): JsonResponse
    {
        $key = 'user.'.$code;
        $locale = str_starts_with($code, 'payment.') ? 'user-payments' : 'user';
        $message = (new Locales('@molecule/api-locales-'.$locale))->t($key, request()->getLocale(), compact('provider'));
        if ($message === $key) {
            $message = match ($code) {
                'payment.portalNotSupported' => "$provider does not offer a billing portal.",
                'payment.noBillingAccount' => "No $provider billing account found for this user.",
                'payment.portalFailed' => "Could not open the $provider billing portal.",
                'payment.subscriptionOwnershipMismatch' => 'This subscription does not belong to your account.',
                'payment.transactionAlreadyClaimed' => 'This purchase is already associated with another account.',
                default => $message,
            };
        }

        return response()->json(['error' => $message, 'errorKey' => $key], $status);
    }

    private function failed(Throwable $error, string $key, string $provider = ''): JsonResponse
    {
        if (Payments::isConfigNotConfiguredError($error)) {
            $details = get_object_vars($error);

            return response()->json(['error' => $error->getMessage(), 'errorKey' => $details['errorKey']], $details['statusCode']);
        }

        return $this->error($key, 500, $provider);
    }

    /** @param array<string,mixed> $fields */
    private function save(string $id, array $fields): JsonResponse
    {
        $props = array_intersect_key($fields, array_flip(['planKey', 'planAutoRenews', 'planExpiresAt']));
        $props['updatedAt'] = now()->format('Y-m-d\TH:i:s.v\Z');
        DB::table('users')->where('id', $id)->update($props);
        try {
            $this->bonds->get('entitlements')?->invalidateCache($id);
        } catch (Throwable) {
            $this->bonds->getLogger()->warn('Entitlement invalidation failed.');
        }

        return response()->json(compact('props'));
    }

    /** @param array<string,mixed> $subscription */
    private function apply(string $id, string $plan, array $subscription): JsonResponse
    {
        $fields = ['planKey' => $plan];
        if (array_key_exists('expiresAt', $subscription)) {
            $fields['planExpiresAt'] = $subscription['expiresAt'];
        }
        if (array_key_exists('autoRenews', $subscription)) {
            $fields['planAutoRenews'] = $subscription['autoRenews'];
        }

        return $this->save($id, $fields);
    }

    public function change(Request $request, string $id): JsonResponse
    {
        $id = $request->attributes->get('userId');
        $key = $request->input('planKey');
        if (! is_string($key)) {
            return $this->error('error.planKeyRequired');
        }
        try {
            $user = DB::table('users')->where('id', $id)->first();
            if (! $user) {
                return $this->error('error.notFound', 404);
            }
            $plans = $this->bonds->get('plans');
            if (! $plans) {
                return $key === '' ? $this->save($id, ['planKey' => '', 'planAutoRenews' => false]) : $this->error('error.failedToUpdatePlan');
            }
            $plan = $plans->findPlan($key);
            $previous = $plans->findPlan($user->planKey ?? '');
            if (! $plan) {
                return $this->error('error.invalidPlan');
            }
            $platform = $plan['platformKey'] ?? null;
            if (! empty($previous['platformKey']) && $previous['platformKey'] !== $platform) {
                $old = $this->bonds->get('payments', $previous['platformKey']);
                if (is_object($old) && is_callable([$old, 'cancelSubscription'])) {
                    $old->cancelSubscription(['userId' => $id]);
                }
            }
            if (! $platform && $plan['planKey'] === '') {
                $active = $user->planExpiresAt && strtotime($user->planExpiresAt) > time();

                return $this->save($id, ['planKey' => $active ? ($user->planKey ?? '') : '', 'planAutoRenews' => false]);
            }
            $gateway = $platform ? $this->bonds->get('payments', $platform) : null;
            if (! is_object($gateway) || ! is_callable([$gateway, 'updateSubscription'])) {
                return $this->error('error.subscriptionActivationRequiresVerification');
            }
            $input = ['userId' => $id, 'newProductId' => $plan['platformProductId']];
            if (isset($previous['platformProductId'])) {
                $input['previousProductId'] = $previous['platformProductId'];
            }
            $quantity = $request->input('quantity');
            if (is_numeric($quantity) && is_finite((float) $quantity)) {
                $input['quantity'] = (int) min(1000, max(1, floor((float) $quantity)));
            }
            $result = $gateway->updateSubscription($input);
            if (! empty($result['checkoutUrl'])) {
                return response()->json(['checkoutUrl' => $result['checkoutUrl']], 201);
            }
            if (empty($result['updated'])) {
                return $this->error('error.failedToUpdateSubscription');
            }

            return $this->apply($id, $plan['planKey'], $result['subscription'] ?? []);
        } catch (Throwable $e) {
            return $this->failed($e, 'error.failedToUpdatePlan');
        }
    }

    public function portal(Request $request, string $id, string $provider): JsonResponse
    {
        $id = $request->attributes->get('userId');
        try {
            $gateway = $this->bonds->require('payments', $provider);
            if (! is_object($gateway) || ! is_callable([$gateway, 'createPortalSession'])) {
                return $this->error('payment.portalNotSupported', 400, $provider);
            }
            $return = $request->input('returnPath');
            $session = $gateway->createPortalSession(['userId' => $id, 'returnUrl' => $this->payments->resolveBillingPortalReturnUrl(is_string($return) ? $return : null)]);
            if (empty($session['url'])) {
                return $this->error('payment.noBillingAccount', 404, $provider);
            }

            return response()->json(array_intersect_key($session, ['id' => 1, 'url' => 1]));
        } catch (Throwable $e) {
            return $this->failed($e, 'payment.portalFailed', $provider);
        }
    }

    public function verify(Request $request, string $id, string $provider): JsonResponse
    {
        $id = $request->attributes->get('userId');
        try {
            $gateway = $this->bonds->require('payments', $provider);
            $plans = $this->bonds->require('plans');
            $subscription = ($gateway->verifyFlow ?? null) === 'subscription' || (empty($gateway->verifyFlow) && is_callable([$gateway, 'verifySubscription']));
            if ($subscription) {
                $ref = $request->input('subscriptionId') ?? $request->query('subscription_id') ?? $request->query('token');
                if (! is_string($ref) || $ref === '') {
                    return $this->error('payment.subscriptionIdRequired', 400, $provider);
                }
                if (! is_object($gateway) || ! is_callable([$gateway, 'verifySubscription'])) {
                    return $this->error('payment.verificationNotConfigured', 500, $provider);
                }
                $verified = $gateway->verifySubscription($ref);
            } else {
                $receipt = $request->input('receipt');
                $key = $request->input('planKey');
                if (! $receipt || ! $key) {
                    return $this->error('payment.receiptAndPlanRequired', 400, $provider);
                }
                $plan = $plans->findPlan($key);
                if (($plan['platformKey'] ?? null) !== $provider) {
                    return $this->error('payment.invalidPlan', 400, $provider);
                }
                $verify = [$gateway, is_callable([$gateway, 'verifyReceipt']) ? 'verifyReceipt' : 'verifyPurchase'];
                if (! is_callable($verify)) {
                    return $this->error('payment.verificationNotConfigured', 500, $provider);
                }
                $verified = $verify($receipt, $plan['platformProductId']);
            }
            if (! $verified) {
                return $this->error('payment.verificationFailed', 400, $provider);
            }
            $records = $this->bonds->get('paymentRecords');
            if (! $records) {
                return $this->error('payment.verificationNotConfigured', 503, $provider);
            }
            $data = $verified['data'] ?? [];
            if ($subscription) {
                $customer = $records->findByUserId($id, $provider)['data']['customerId'] ?? null;
                if ($customer ? $customer !== ($data['customerId'] ?? null) : ($data['viaCheckoutSession'] ?? null) !== true) {
                    return $this->error('payment.subscriptionOwnershipMismatch', 403, $provider);
                }
            }
            $transaction = $verified['transactionId'] ?? null;
            if (! $transaction) {
                return $this->error('payment.verificationFailed', 400, $provider);
            }
            $existing = $records->findByTransaction($provider, $transaction);
            if ($existing && $existing['userId'] !== $id) {
                return $this->error('payment.transactionAlreadyClaimed', 403, $provider);
            }
            $plan = $plans->findPlanByProductId($verified['productId']) ?? (! empty($verified['priceId']) ? $plans->findPlanByProductId($verified['priceId']) : null);
            if (! $plan) {
                return $this->error('payment.unknownPlan', 400, $provider);
            }
            $record = ['userId' => $id, 'platformKey' => $provider, 'transactionId' => $transaction, 'productId' => $verified['productId'], 'data' => $data];
            if (isset($receipt)) {
                $record['receipt'] = $receipt;
            }
            try {
                $records->store($record);
            } catch (Throwable) {
                if (($records->findByTransaction($provider, $transaction)['userId'] ?? null) !== $id) {
                    return $this->error('payment.transactionAlreadyClaimed', 403, $provider);
                }
            }

            return $this->apply($id, $plan['planKey'], $verified);
        } catch (Throwable $e) {
            return $this->failed($e, 'payment.verificationFailed', $provider);
        }
    }

    public function notify(Request $request, string $provider): Response
    {
        $gateway = $this->bonds->get('payments', $provider);
        $webhook = $gateway && (($gateway->notificationFlow ?? null) === 'webhook' || (empty($gateway->notificationFlow) && is_callable([$gateway, 'handleWebhookEvent'])));
        if (! $webhook && env('PAYMENT_NOTIFICATION_REQUIRE_SECRET', true) !== false) {
            $secret = env('PAYMENT_NOTIFICATION_SECRET');
            $supplied = $request->header('x-payment-notification-secret') ?: $request->query('secret');
            if (! is_string($secret) || $secret === '' || ! is_string($supplied) || ! hash_equals($secret, $supplied)) {
                return $this->error('error.webhookUnauthorized', 401);
            }
        }
        $ok = response('OK', 200);
        $plans = $this->bonds->get('plans');
        $records = $this->bonds->get('paymentRecords');
        if (! $plans || ! $gateway) {
            return $ok;
        }
        try {
            if ($webhook) {
                if (! is_object($gateway) || ! is_callable([$gateway, 'handleWebhookEvent'])) {
                    return $ok;
                }
                $event = $gateway->handleWebhookEvent($request);
                if (! $event) {
                    return response()->json(['error' => 'Invalid webhook event'], 400);
                }
                $type = $event['type'];
                $details = $event['subscription'] ?? [];
                if (empty($details['customerId'])) {
                    return $ok;
                }
                $payment = $records?->findByCustomerData($provider, 'customerId', $details['customerId']);
            } else {
                if (! is_object($gateway) || ! is_callable([$gateway, 'parseNotification'])) {
                    return $ok;
                }
                $details = $gateway->parseNotification($request->json()->all());
                if (empty($details['transactionId'])) {
                    return $ok;
                }
                $type = $details['type'];
                $payment = $records?->findByTransaction($provider, $details['transactionId']);
            }
            if (! $payment) {
                return $ok;
            }
            $id = $payment['userId'];
            if (in_array($type, ['canceled', 'expired', 'refund', 'revoked'], true)) {
                $this->save($id, ['planKey' => '', 'planAutoRenews' => false]);

                return $ok;
            }
            if ($webhook) {
                if (($details['isActive'] ?? true) === false || (isset($details['status']) && ! Payments::isActiveStatus($details['status']))) {
                    return $ok;
                }
            } else {
                if (empty($details['expiresAt'])) {
                    return $ok;
                }
                $details['autoRenews'] ??= true;
            }
            $plan = isset($details['productId']) ? $plans->findPlanByProductId($details['productId']) : null;
            if (! $plan && $webhook && isset($details['priceId'])) {
                $plan = $plans->findPlanByProductId($details['priceId']);
            }
            if ($plan) {
                $this->apply($id, $plan['planKey'], $details);
            }
        } catch (Throwable) {
            $this->bonds->getLogger()->error('Payment notification failed.');
        }

        return $ok;
    }
}
