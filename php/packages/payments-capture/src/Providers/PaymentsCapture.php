<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\Payments;

final class PaymentsCapture
{
    use CaptureWebhook;

    public readonly string $providerName;

    public readonly string $verifyFlow;

    public readonly string $notificationFlow;

    public readonly bool $isCapture;

    /** @var array<string,list<array<string,mixed>>> */
    private array $records;

    /** @var array<string,int> */
    private array $counters = [];

    /** @param array<string,mixed> $options */
    public function __construct(private readonly array $options = [], private readonly Payments $payments = new Payments)
    {
        $this->providerName = $options['providerName'] ?? 'stripe';
        $this->verifyFlow = 'subscription';
        $this->notificationFlow = 'webhook';
        $this->isCapture = true;
        $this->clear();
    }

    public function clear(): void
    {
        $this->counters = [];
        $this->records = array_fill_keys(['customers', 'checkoutSessions', 'subscriptions', 'setupIntents', 'paymentMethods', 'refunds', 'portalSessions', 'webhookEvents', 'webhookDeliveries', 'operations'], []);
    }

    /** @return array<string,list<array<string,mixed>>> */
    public function getCaptured(): array
    {
        return $this->records;
    }

    private function now(): int
    {
        return isset($this->options['now']) ? ($this->options['now'])() : (int) floor(microtime(true) * 1000);
    }

    private function seconds(): int
    {
        return intdiv($this->now(), 1000);
    }

    private function nextId(string $prefix): string
    {
        $n = $this->counters[$prefix] = ($this->counters[$prefix] ?? 0) + 1;

        return $prefix.'_capture_'.str_pad((string) $n, 6, '0', STR_PAD_LEFT);
    }

    private function log(string $method, mixed $args, string $outcome = 'ok'): void
    {
        $this->records['operations'][] = compact('method', 'args', 'outcome') + ['at' => $this->now()];
    }

    private function end(int $start, string $price): int
    {
        $interval = $this->options['catalog'][$price]['interval'] ?? 'month';
        if (! in_array($interval, ['day', 'week', 'year'], true)) {
            $interval = 'month';
        }

        return (new \DateTimeImmutable('@'.$start))->modify('+1 '.$interval)->getTimestamp();
    }

    private static function iso(int $seconds): string
    {
        return gmdate('Y-m-d\TH:i:s.000\Z', $seconds);
    }

    private function index(string $table, string $id): ?int
    {
        foreach ($this->records[$table] as $i => $item) {
            if ($item['id'] === $id) {
                return $i;
            }
        }

        return null;
    }

    private function required(string $table, string $id, string $label): int
    {
        return $this->index($table, $id) ?? throw new PaymentsCaptureError('payments.capture.notFound', 'No captured '.$label.' with id "'.$id.'".');
    }

    private function customer(string $userId, bool $create): ?string
    {
        foreach ($this->records['customers'] as $row) {
            if (($row['userId'] ?? null) === $userId) {
                return $row['id'];
            }
        }
        if (! $create) {
            return null;
        }
        $id = $this->nextId('cus');
        $this->records['customers'][] = compact('id', 'userId') + ['createdAt' => $this->now()];

        return $id;
    }

    /** @return array<string,mixed> */
    private function settle(int $i): array
    {
        $s = $this->records['subscriptions'][$i];
        if ($s['cancelAtPeriodEnd'] && $s['status'] !== 'canceled' && $this->seconds() >= $s['currentPeriodEnd']) {
            $s['status'] = 'canceled';
            $s['canceledAt'] = $s['currentPeriodEnd'];
            $this->records['subscriptions'][$i] = $s;
        }

        return $s;
    }

    private function latest(string $userId): ?int
    {
        for ($i = count($this->records['subscriptions']) - 1; $i >= 0; $i--) {
            if ($this->records['subscriptions'][$i]['userId'] === $userId) {
                return $i;
            }
        }

        return null;
    }

    /** @param array<string,mixed> $params
     * @return array<string,mixed> */
    public function updateSubscription(array $params): array
    {
        $userId = $params['userId'];
        $priceId = $params['newProductId'];
        $quantity = max(1, (int) floor($params['quantity'] ?? 1));
        $price = $this->options['catalog'][$priceId] ?? null;
        if ($priceId === '' || (! empty($this->options['strictCatalog']) && $price === null)) {
            $this->log(__FUNCTION__, $params, 'error');

            return ['updated' => false];
        }
        $productId = $price['productId'] ?? $priceId;
        $i = $this->latest($userId);
        if ($i !== null) {
            $s = $this->settle($i);
            if (Payments::isActiveStatus($s['status'])) {
                $this->records['subscriptions'][$i] = array_replace($s, compact('priceId', 'productId', 'quantity'));
                $this->log(__FUNCTION__, $params);

                return ['updated' => true, 'subscription' => ['expiresAt' => self::iso($s['currentPeriodEnd']), 'autoRenews' => ! $s['cancelAtPeriodEnd']]];
            }
            if (! in_array($s['status'], ['canceled', 'incomplete_expired'], true)) {
                $this->log(__FUNCTION__, $params, 'error');

                return ['updated' => false];
            }
        }
        foreach ($this->records['checkoutSessions'] as $session) {
            if ($session['status'] === 'open' && $session['userId'] === $userId && $session['priceId'] === $priceId && $session['quantity'] === $quantity && $this->now() - $session['createdAt'] < 300000) {
                $this->log(__FUNCTION__, $params);

                return ['updated' => false, 'checkoutUrl' => $session['url']];
            }
        }
        $id = $this->nextId('cs');
        $redirect = $this->payments->resolveCheckoutRedirectUrls(['provider' => $this->providerName, 'sessionIdToken' => '{CHECKOUT_SESSION_ID}']);
        $successUrl = str_replace('{CHECKOUT_SESSION_ID}', $id, $redirect['successUrl']);
        $customerId = $this->customer($userId, true);
        $this->records['checkoutSessions'][] = compact('id', 'userId', 'customerId', 'priceId', 'productId', 'quantity') + ['status' => 'open', 'url' => $successUrl, 'successUrl' => $successUrl, 'cancelUrl' => $redirect['cancelUrl'], 'createdAt' => $this->now()];
        if ($this->options['autoCompleteCheckout'] ?? true) {
            $this->completeCheckout($id);
        }
        $this->log(__FUNCTION__, $params);

        return ['updated' => false, 'checkoutUrl' => $successUrl];
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function completeCheckout(string $sessionId, array $options = []): array
    {
        $i = $this->required('checkoutSessions', $sessionId, 'checkout session');
        $s = $this->records['checkoutSessions'][$i];
        if ($s['status'] !== 'open') {
            throw new PaymentsCaptureError('payments.capture.invalidState', 'Checkout session "'.$sessionId.'" is already '.$s['status'].'.');
        }
        if (($options['outcome'] ?? null) === 'declined') {
            $s['status'] = 'expired';
        } else {
            $start = $this->seconds();
            $id = $this->nextId('sub');
            $this->records['subscriptions'][] = ['id' => $id, 'itemId' => $this->nextId('si'), 'customerId' => $s['customerId'], 'userId' => $s['userId'], 'priceId' => $s['priceId'], 'productId' => $s['productId'], 'quantity' => $s['quantity'], 'status' => 'active', 'currentPeriodStart' => $start, 'currentPeriodEnd' => $this->end($start, $s['priceId']), 'cancelAtPeriodEnd' => false, 'canceledAt' => null, 'createdAt' => $this->now()];
            $s['status'] = 'complete';
            $s['subscriptionId'] = $id;
        }

        return $this->records['checkoutSessions'][$i] = $s;
    }

    /** @return array<string,mixed>|null */
    public function verifySubscription(string $subscriptionId): ?array
    {
        $viaCheckoutSession = str_starts_with($subscriptionId, 'cs_');
        $resolved = $subscriptionId;
        if ($viaCheckoutSession) {
            $i = $this->index('checkoutSessions', $subscriptionId);
            $resolved = $this->records['checkoutSessions'][$i]['subscriptionId'] ?? '';
        }
        $i = $this->index('subscriptions', $resolved);
        $s = $i === null ? null : $this->settle($i);
        if (! $s || ! Payments::isActiveStatus($s['status']) || $this->now() >= $s['currentPeriodEnd'] * 1000) {
            $this->log(__FUNCTION__, compact('subscriptionId'), 'null');

            return null;
        }
        $this->log(__FUNCTION__, compact('subscriptionId'));

        return ['productId' => $s['productId'], 'priceId' => $s['priceId'], 'transactionId' => $s['id'], 'expiresAt' => self::iso($s['currentPeriodEnd']), 'autoRenews' => ! $s['cancelAtPeriodEnd'], 'data' => ['customerId' => $s['customerId'], 'subscriptionId' => $s['id'], 'viaCheckoutSession' => $viaCheckoutSession]];
    }

    /** @param array<string,mixed> $params */
    public function cancelSubscription(array $params): bool
    {
        $i = $this->latest($params['userId']);
        if ($i === null || in_array($this->settle($i)['status'], ['canceled', 'incomplete_expired'], true)) {
            $this->log(__FUNCTION__, $params, 'error');

            return false;
        }
        $this->records['subscriptions'][$i]['cancelAtPeriodEnd'] = true;
        $this->log(__FUNCTION__, $params);

        return true;
    }

    /** @param array<string,mixed> $params
     * @return array<string,mixed>|null */
    public function createPortalSession(array $params): ?array
    {
        $userId = $params['userId'];
        $customerId = $this->customer($userId, false);
        if (! $customerId) {
            $this->log(__FUNCTION__, $params, 'null');

            return null;
        }
        $url = $params['returnUrl'] ?? $this->payments->resolveBillingPortalReturnUrl();
        $id = $this->nextId('bps');
        $this->records['portalSessions'][] = compact('id', 'userId', 'customerId', 'url') + ['createdAt' => $this->now()];
        $this->log(__FUNCTION__, $params);

        return compact('id', 'url');
    }

    /** @param array<string,mixed> $params
     * @return array<string,mixed> */
    public function createSetupIntent(array $params): array
    {
        $customerId = $params['customerId'] ?? null;
        if ($customerId) {
            if ($this->index('customers', $customerId) === null) {
                $this->log(__FUNCTION__, $params, 'error');
                throw new PaymentsCaptureError('payments.capture.notFound', 'No captured customer with id "'.$customerId.'".');
            }
        } else {
            $customerId = $this->nextId('cus');
            $this->records['customers'][] = ['id' => $customerId] + array_intersect_key($params['metadata'] ?? [], ['userId' => 1]) + ['createdAt' => $this->now()];
        }
        $id = $this->nextId('seti');
        $clientSecret = $id.'_secret_capture';
        $result = compact('id', 'clientSecret', 'customerId');
        $this->records['setupIntents'][] = $result + ['status' => 'requires_payment_method', 'metadata' => $params['metadata'] ?? [], 'createdAt' => $this->now()];
        $this->log(__FUNCTION__, $params);

        return $result;
    }

    /** @param array<string,mixed> $card
     * @return array<string,mixed> */
    public function confirmSetupIntent(string $setupIntentId, array $card = []): array
    {
        $i = $this->required('setupIntents', $setupIntentId, 'SetupIntent');
        $intent = $this->records['setupIntents'][$i];
        if ($intent['status'] !== 'requires_payment_method') {
            throw new PaymentsCaptureError('payments.capture.invalidState', 'SetupIntent "'.$setupIntentId.'" is already '.$intent['status'].'.');
        }
        $method = ['id' => $this->nextId('pm'), 'customerId' => $intent['customerId'], 'brand' => $card['brand'] ?? 'visa', 'last4' => $card['last4'] ?? '4242', 'expMonth' => $card['expMonth'] ?? 12, 'expYear' => $card['expYear'] ?? ((int) gmdate('Y', $this->seconds()) + 3), 'createdAt' => $this->now()];
        $this->records['paymentMethods'][] = $method;
        $this->records['setupIntents'][$i]['status'] = 'succeeded';
        $this->records['setupIntents'][$i]['paymentMethodId'] = $method['id'];

        return $method;
    }

    /** @return array<string,mixed>|null */
    public function getPaymentMethod(string $providerPaymentMethodId): ?array
    {
        $i = $this->index('paymentMethods', $providerPaymentMethodId);
        $this->log(__FUNCTION__, compact('providerPaymentMethodId'), $i === null ? 'null' : 'ok');
        if ($i === null) {
            return null;
        }
        $method = $this->records['paymentMethods'][$i];
        unset($method['createdAt']);
        if ($method['customerId'] === null) {
            unset($method['customerId']);
        }

        return $method;
    }

    public function detachPaymentMethod(string $providerPaymentMethodId): bool
    {
        $i = $this->index('paymentMethods', $providerPaymentMethodId);
        $ok = $i !== null && isset($this->records['paymentMethods'][$i]['customerId']);
        if ($ok) {
            $this->records['paymentMethods'][$i]['customerId'] = null;
        }
        $this->log(__FUNCTION__, compact('providerPaymentMethodId'), $ok ? 'ok' : 'error');

        return $ok;
    }

    /** @return array<string,mixed> */
    public function renewSubscription(string $id): array
    {
        return $this->advance($id, false);
    }

    /** @return array<string,mixed> */
    public function failRenewal(string $id): array
    {
        return $this->advance($id, true);
    }

    /** @return array<string,mixed> */
    private function advance(string $id, bool $fail): array
    {
        $i = $this->required('subscriptions', $id, 'subscription');
        $s = $this->settle($i);
        if ($fail ? ! Payments::isActiveStatus($s['status']) : in_array($s['status'], ['canceled', 'incomplete_expired'], true)) {
            throw new PaymentsCaptureError('payments.capture.invalidState', 'Subscription "'.$id.'" is '.$s['status'].($fail ? '; only an active subscription can fail a renewal.' : ' and cannot renew.'));
        }
        $s['currentPeriodStart'] = $s['currentPeriodEnd'];
        $s['currentPeriodEnd'] = $this->end($s['currentPeriodStart'], $s['priceId']);
        $s['status'] = $fail ? 'past_due' : 'active';

        return $this->records['subscriptions'][$i] = $s;
    }

    /** @param array<string,mixed> $input
     * @return array<string,mixed> */
    public function refund(array $input): array
    {
        $i = $this->required('subscriptions', $input['subscriptionId'], 'subscription');
        $s = $this->settle($i);
        $price = $this->options['catalog'][$s['priceId']] ?? [];
        $cancel = $input['cancelSubscription'] ?? true;
        $record = ['id' => $this->nextId('re'), 'subscriptionId' => $s['id'], 'amount' => $input['amount'] ?? (isset($price['unitAmount']) ? $price['unitAmount'] * $s['quantity'] : null), 'currency' => $price['currency'] ?? 'usd'] + array_intersect_key($input, ['reason' => true]) + ['canceledSubscription' => $cancel, 'createdAt' => $this->now()];
        if ($cancel && $s['status'] !== 'canceled') {
            $s['status'] = 'canceled';
            $s['canceledAt'] = $this->seconds();
            $s['cancelAtPeriodEnd'] = false;
            $this->records['subscriptions'][$i] = $s;
        }
        $this->records['refunds'][] = $record;

        return $record;
    }

    /** @param array<string,mixed> $args */
    private function refuse(string $method, array $args, string $reason): never
    {
        $this->log($method, $args, 'refused');
        throw new PaymentsCaptureError('payments.capture.unsupported', "$method is not simulated by @molecule/api-payments-capture: $reason");
    }

    public function verifyReceipt(string $receipt, string $productId): never
    {
        $this->refuse(__FUNCTION__, compact('productId'), 'App Store receipts are signed by Apple and cannot be verified offline. This provider simulates a hosted-checkout vendor (verifyFlow "subscription").');
    }

    public function verifyPurchase(string $receipt, string $productId): never
    {
        $this->refuse(__FUNCTION__, compact('productId'), 'Google Play purchase tokens are issued by Google and cannot be verified offline. This provider simulates a hosted-checkout vendor (verifyFlow "subscription").');
    }

    public function parseNotification(mixed $body): never
    {
        $bodyType = match (gettype($body)) {
            'integer','double' => 'number','string' => 'string','boolean' => 'boolean',default => 'object'
        };
        $this->refuse(__FUNCTION__, compact('bodyType'), 'server-to-server store notifications come from Apple/Google. This provider delivers signed webhooks instead (notificationFlow "webhook") — use handleWebhookEvent.');
    }
}
