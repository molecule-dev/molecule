<?php

declare(strict_types=1);

namespace Molecule\Providers;

trait CaptureWebhook
{
    private const DEV = 'whsec_capture_dev_secret';

    public string $webhookSecret{get => $this->options['webhookSecret'] ?? (getenv('PAYMENTS_CAPTURE_WEBHOOK_SECRET') ?: self::DEV); }

    /** @param array<string,mixed> $s
     * @return array<string,mixed> */
    private function subscriptionObject(array $s): array
    {
        $p = $this->options['catalog'][$s['priceId']] ?? [];
        $price = ['id' => $s['priceId'], 'object' => 'price', 'product' => $s['productId'], 'unit_amount' => $p['unitAmount'] ?? null, 'currency' => $p['currency'] ?? 'usd', 'recurring' => ['interval' => $p['interval'] ?? 'month']];
        $period = ['current_period_start' => $s['currentPeriodStart'], 'current_period_end' => $s['currentPeriodEnd']];
        $item = ['id' => $s['itemId'], 'object' => 'subscription_item', 'quantity' => $s['quantity']] + $period + compact('price');

        return ['id' => $s['id'], 'object' => 'subscription', 'customer' => $s['customerId'], 'status' => $s['status'], 'cancel_at_period_end' => $s['cancelAtPeriodEnd'], 'canceled_at' => $s['canceledAt']] + $period + ['start_date' => intdiv($s['createdAt'], 1000), 'livemode' => false, 'metadata' => ['userId' => $s['userId']], 'items' => ['object' => 'list', 'data' => [$item]]];
    }

    /** @param array<string,mixed> $s
     * @return array<string,mixed> */
    private function sessionObject(array $s): array
    {
        return ['id' => $s['id'], 'object' => 'checkout.session', 'mode' => 'subscription', 'status' => $s['status'], 'payment_status' => $s['status'] === 'complete' ? 'paid' : 'unpaid', 'customer' => $s['customerId'], 'subscription' => $s['subscriptionId'] ?? null, 'client_reference_id' => $s['userId'], 'metadata' => ['userId' => $s['userId']], 'url' => $s['url'], 'success_url' => $s['successUrl'], 'cancel_url' => $s['cancelUrl'], 'created' => intdiv($s['createdAt'], 1000), 'livemode' => false];
    }

    /** @param array<string,mixed> $input
     * @return array<string,mixed> */
    public function buildWebhookRequest(array $input): array
    {
        if (! empty($input['subscriptionId'])) {
            $object = $this->subscriptionObject($this->settle($this->required('subscriptions', $input['subscriptionId'], 'subscription')));
        } elseif (! empty($input['checkoutSessionId'])) {
            $object = $this->sessionObject($this->records['checkoutSessions'][$this->required('checkoutSessions', $input['checkoutSessionId'], 'checkout session')]);
        } elseif (isset($input['object'])) {
            $object = (object) $input['object'];
        } else {
            throw new PaymentsCaptureError('payments.capture.invalidState', 'buildWebhookRequest needs a subscriptionId, a checkoutSessionId or an explicit object.');
        }
        $created = intdiv($input['signedAt'] ?? $this->now(), 1000);
        $id = $this->nextId('evt');
        $type = $input['type'];
        $event = ['id' => $id, 'object' => 'event', 'created' => $created, 'type' => $type, 'livemode' => false, 'pending_webhooks' => 1, 'request' => ['id' => null, 'idempotency_key' => null], 'data' => compact('object')];
        $rawBody = json_encode($event, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_LINE_TERMINATORS);
        $signature = "t=$created,v1=".hash_hmac('sha256', $created.'.'.$rawBody, $input['secret'] ?? $this->webhookSecret);
        $this->records['webhookEvents'][] = compact('id', 'type', 'rawBody', 'signature') + ['createdAt' => $this->now()];

        return ['rawBody' => $rawBody, 'body' => $rawBody, 'headers' => ['stripe-signature' => $signature, 'content-type' => 'application/json'], 'event' => $event];
    }

    private function valid(string $raw, string $signature): bool
    {
        $secret = $this->webhookSecret;
        if ((in_array('production', [$_ENV['APP_ENV'] ?? getenv('APP_ENV'), $_ENV['NODE_ENV'] ?? getenv('NODE_ENV')], true)) && $secret === self::DEV) {
            throw new \RuntimeException("The payments stand-in provider has no webhook secret of its own, and its development secret is not accepted in production. Set PAYMENTS_CAPTURE_WEBHOOK_SECRET, or the provider's webhookSecret option, before serving webhook requests.");
        }
        $timestamp = null;
        $signatures = [];
        foreach (explode(',', $signature) as $part) {
            [$key,$v] = array_pad(array_map('trim', explode('=', $part, 2)), 2, '');
            if ($key === 't') {
                $timestamp = is_numeric($v) ? (float) $v : null;
            }
            if ($key === 'v1') {
                $signatures[] = $v;
            }
        }
        $limit = $this->options['webhookToleranceSeconds'] ?? 300;
        if ($secret === '' || $timestamp === null || ! is_finite($timestamp) || ($limit > 0 && abs($this->seconds() - $timestamp) > $limit)) {
            return false;
        }
        $expected = hash_hmac('sha256', $timestamp.'.'.$raw, $secret);
        foreach ($signatures as $value) {
            if (hash_equals($expected, $value)) {
                return true;
            }
        }

        return false;
    }

    /** @param array<string,mixed>|object $request
     * @return array<string,mixed>|null */
    public function handleWebhookEvent(array|object $request): ?array
    {
        if (is_object($request)) {
            if (! is_callable([$request, 'getContent']) || ! is_callable([$request, 'header'])) {
                throw new \InvalidArgumentException('Expected a Laravel request');
            }
            $request = ['rawBody' => $request->getContent(), 'headers' => ['stripe-signature' => $request->header('stripe-signature')]];
        }
        $raw = ($request['rawBody'] ?? null) ?: ($request['body'] ?? '');
        $signature = array_change_key_case($request['headers'] ?? [])['stripe-signature'] ?? '';
        if (is_array($signature)) {
            $signature = $signature[0] ?? '';
        }
        $event = is_string($raw) && $raw !== '' && is_string($signature) && $signature !== '' && $this->valid($raw, $signature) ? json_decode($raw, true) : null;
        $type = $event['type'] ?? null;
        $verified = is_string($type);
        $result = $verified ? $this->parseEvent($type, $event['data']['object'] ?? []) : null;
        $record = compact('verified');
        if ($verified) {
            $record['type'] = $type;
        }
        if (isset($event['id'])) {
            $record['eventId'] = $event['id'];
        }
        $this->records['webhookDeliveries'][] = $record + ['result' => $result, 'receivedAt' => $this->now()];
        $this->log(__FUNCTION__, $verified ? compact('type') : ['signed' => (bool) $signature], $verified ? 'ok' : 'null');

        return $result;
    }

    /** @param array<string,mixed> $object
     * @return array<string,mixed> */
    private function parseEvent(string $type, array $object): array
    {
        if (! str_starts_with($type, 'customer.subscription.')) {
            return compact('type');
        }
        $mapped = match (substr($type, 22)) {
            'created' => 'created','updated','resumed','pending_update_applied' => 'renewed','deleted' => 'canceled','paused' => 'paused','pending_update_expired' => 'expired','trial_will_end' => 'trial_ending',default => $type
        };
        $item = $object['items']['data'][0] ?? [];
        $sub = [];
        foreach (['customerId' => $object['customer'] ?? null, 'productId' => $item['price']['product'] ?? null, 'priceId' => $item['price']['id'] ?? null] as $key => $value) {
            if ($value) {
                $sub[$key] = (string) $value;
            }
        }
        $period = $item['current_period_end'] ?? $object['current_period_end'] ?? null;
        if (is_int($period) && $period !== 0 && abs($period) <= 8640000000000) {
            $sub['expiresAt'] = self::iso($period);
        }
        $sub['autoRenews'] = $type !== 'customer.subscription.deleted' && empty($object['canceled_at']) && empty($object['cancel_at_period_end']);
        $raw = $object['status'] ?? '';
        $sub['status'] = match ($raw) {
            'active','trialing','canceled','paused' => $raw,'unpaid','past_due' => 'past_due','incomplete' => 'pending','incomplete_expired' => 'expired',default => 'unknown'
        };
        $sub['isActive'] = in_array($raw, ['active', 'trialing'], true);

        return ['type' => $mapped, 'subscription' => $sub];
    }
}
