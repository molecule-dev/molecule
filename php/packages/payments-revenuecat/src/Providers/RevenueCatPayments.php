<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\ConfigurationError;
use Molecule\Core\Payments;
use RuntimeException;
use Throwable;

final readonly class RevenueCatPayments
{
    public const string REVENUECAT_API_BASE_URL = 'https://api.revenuecat.com/v1';

    public const string REVENUECAT_SIGNATURE_HEADER = 'x-revenuecat-webhook-signature';

    public const int DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300;

    private const float MAX_DATE_MS = 8.64e15;

    /** @var array<string,string> */
    private const array EVENT_TYPE_MAP = [
        'INITIAL_PURCHASE' => 'created',
        'NON_RENEWING_PURCHASE' => 'created',
        'RENEWAL' => 'renewed',
        'UNCANCELLATION' => 'renewed',
        'PRODUCT_CHANGE' => 'renewed',
        'SUBSCRIPTION_EXTENDED' => 'renewed',
        'REFUND_REVERSED' => 'renewed',
        'TEMPORARY_ENTITLEMENT_GRANT' => 'renewed',
        'EXPIRATION' => 'expired',
        'SUBSCRIPTION_PAUSED' => 'paused',
        'BILLING_ISSUE' => 'billing_issue',
    ];

    /** @var list<string> */
    private const array NON_ENTITLEMENT_EVENT_TYPES = [
        'TRANSFER',
        'INVOICE_ISSUANCE',
        'SUBSCRIBER_ALIAS',
        'EXPERIMENT_ENROLLMENT',
        'VIRTUAL_CURRENCY_TRANSACTION',
    ];

    /** @var list<string> */
    private const array NON_RENEWING_EVENT_TYPES = [
        'NON_RENEWING_PURCHASE',
        'CANCELLATION',
        'EXPIRATION',
        'SUBSCRIPTION_PAUSED',
        'BILLING_ISSUE',
        'TEMPORARY_ENTITLEMENT_GRANT',
    ];

    /** @var array<string,array{description:string,helpUrl:string}> */
    private const array SECRET_META = [
        'REVENUECAT_SECRET_API_KEY' => [
            'description' => 'RevenueCat secret API key — RevenueCat dashboard → Project settings → API keys → "Secret API keys" → New; this is the server-only key, NOT the public SDK key that ships inside your app.',
            'helpUrl' => 'https://app.revenuecat.com/',
        ],
        'REVENUECAT_WEBHOOK_SIGNING_SECRET' => [
            'description' => 'RevenueCat webhook HMAC signing secret — RevenueCat dashboard → Integrations → Webhooks → enable "HMAC webhook signing" and copy the secret; it is shown only at creation or rotation and cannot be retrieved later.',
            'helpUrl' => 'https://app.revenuecat.com/',
        ],
    ];

    public string $providerName;

    public string $verifyFlow;

    public string $notificationFlow;

    private ClientInterface $http;

    /**
     * @param  array<string,string>|null  $environment
     * @param  (Closure(): int)|null  $clock
     */
    public function __construct(
        ?ClientInterface $http = null,
        private ?array $environment = null,
        private ?Closure $clock = null,
    ) {
        $this->providerName = 'revenuecat';
        $this->verifyFlow = 'receipt';
        $this->notificationFlow = 'webhook';
        $this->http = $http ?? new Client;
    }

    public function getBaseUrl(): string
    {
        $configured = $this->env('REVENUECAT_BASE_URL');

        return rtrim($configured !== '' ? $configured : self::REVENUECAT_API_BASE_URL, '/');
    }

    public function sandboxPurchasesAllowed(): bool
    {
        return $this->env('REVENUECAT_ALLOW_SANDBOX') === 'true';
    }

    public function assertPurchaseEnvironmentAllowed(?bool $isSandbox): void
    {
        if ($isSandbox !== true) {
            return;
        }
        if ($this->sandboxPurchasesAllowed()) {
            return;
        }

        throw new RuntimeException('Sandbox purchases are not accepted.');
    }

    /** @return array<string,mixed> */
    public function getSubscriber(string $appUserId): array
    {
        $apiKey = $this->env('REVENUECAT_SECRET_API_KEY');
        if ($apiKey === '') {
            throw self::configNotConfigured('REVENUECAT_SECRET_API_KEY', 'payments');
        }

        $url = $this->getBaseUrl().'/subscribers/'.rawurlencode($appUserId);
        $response = $this->http->request('GET', $url, [
            'headers' => [
                'Authorization' => 'Bearer '.$apiKey,
                'Accept' => 'application/json',
            ],
            'http_errors' => false,
        ]);

        $status = $response->getStatusCode();
        $decoded = json_decode((string) $response->getBody(), true);
        $body = is_array($decoded) ? $decoded : null;

        if ($status < 200 || $status >= 300) {
            $message = is_string($body['message'] ?? null) && $body['message'] !== ''
                ? $body['message']
                : "RevenueCat responded with {$status}.";
            $code = isset($body['code']) && (is_string($body['code']) || is_int($body['code']) || is_float($body['code']))
                ? (string) $body['code']
                : null;

            throw new RevenueCatApiError($message, $status, $code);
        }

        if (! is_array($body['subscriber'] ?? null)) {
            throw new RevenueCatApiError('RevenueCat response contained no subscriber object.', $status);
        }

        /** @var array<string,mixed> $body */
        return $body;
    }

    /** @param array<string,mixed> $subscription */
    public static function getEffectiveExpiry(array $subscription): ?int
    {
        $expires = self::toMs(is_string($subscription['expires_date'] ?? null) ? $subscription['expires_date'] : null);
        $grace = self::toMs(is_string($subscription['grace_period_expires_date'] ?? null) ? $subscription['grace_period_expires_date'] : null);
        if ($expires === null) {
            return $grace;
        }
        if ($grace === null) {
            return $expires;
        }

        return max($expires, $grace);
    }

    /** @param array<string,mixed> $subscription */
    public static function getStoreTransactionId(array $subscription): ?string
    {
        $id = $subscription['store_transaction_id'] ?? null;
        if ($id === null || $id === '') {
            return null;
        }
        if (is_string($id) || is_int($id) || is_float($id)) {
            return (string) $id;
        }

        return null;
    }

    /**
     * @param  array<string,mixed>  $subscriber
     * @return array{productId:string,entitlementId?:string,subscription:array<string,mixed>}|null
     */
    public static function findSubscription(array $subscriber, string $identifier): ?array
    {
        $entitlements = is_array($subscriber['entitlements'] ?? null) ? $subscriber['entitlements'] : [];
        $subscriptions = is_array($subscriber['subscriptions'] ?? null) ? $subscriber['subscriptions'] : [];

        if (isset($entitlements[$identifier]) && is_array($entitlements[$identifier])) {
            $productId = is_string($entitlements[$identifier]['product_identifier'] ?? null)
                ? $entitlements[$identifier]['product_identifier']
                : '';
            if ($productId !== '' && isset($subscriptions[$productId]) && is_array($subscriptions[$productId])) {
                /** @var array<string,mixed> $sub */
                $sub = $subscriptions[$productId];

                return [
                    'productId' => $productId,
                    'entitlementId' => $identifier,
                    'subscription' => $sub,
                ];
            }

            return null;
        }

        if (! isset($subscriptions[$identifier]) || ! is_array($subscriptions[$identifier])) {
            return null;
        }

        $entitlementId = null;
        foreach ($entitlements as $key => $entitlement) {
            if (is_array($entitlement) && ($entitlement['product_identifier'] ?? null) === $identifier) {
                $entitlementId = (string) $key;
                break;
            }
        }

        /** @var array<string,mixed> $sub */
        $sub = $subscriptions[$identifier];
        $result = [
            'productId' => $identifier,
            'subscription' => $sub,
        ];
        if ($entitlementId !== null) {
            $result['entitlementId'] = $entitlementId;
        }

        return $result;
    }

    /**
     * @param  array<string,mixed>  $subscriber
     * @return array{productId:string,entitlementId?:string,subscription:array<string,mixed>}|null
     */
    public static function getLatestSubscription(array $subscriber): ?array
    {
        $subscriptions = is_array($subscriber['subscriptions'] ?? null) ? $subscriber['subscriptions'] : [];
        $latest = null;
        $latestExpiry = 0;

        foreach ($subscriptions as $productId => $subscription) {
            if (! is_array($subscription)) {
                continue;
            }
            /** @var array<string,mixed> $subscription */
            $expiry = self::getEffectiveExpiry($subscription);
            if ($expiry === null) {
                continue;
            }
            if ($latest === null || $expiry > $latestExpiry) {
                $latest = self::findSubscription($subscriber, (string) $productId) ?? [
                    'productId' => (string) $productId,
                    'subscription' => $subscription,
                ];
                $latestExpiry = $expiry;
            }
        }

        return $latest;
    }

    /** @param array<string,mixed>|null $subscription */
    public function isSubscriptionActive(?array $subscription): bool
    {
        if ($subscription === null) {
            return false;
        }
        if (! empty($subscription['refunded_at'])) {
            return false;
        }
        $expiry = self::getEffectiveExpiry($subscription);
        if ($expiry === null) {
            return false;
        }

        return $expiry > $this->nowMs();
    }

    /** @param array<string,mixed> $subscription */
    public static function willSubscriptionRenew(array $subscription): bool
    {
        if (! empty($subscription['unsubscribe_detected_at'])) {
            return false;
        }
        if (! empty($subscription['refunded_at'])) {
            return false;
        }

        return true;
    }

    /** @param array<string,mixed> $subscription */
    public function normalizeSubscriptionStatus(array $subscription): string
    {
        if (! empty($subscription['refunded_at'])) {
            return 'canceled';
        }
        if (! $this->isSubscriptionActive($subscription)) {
            return 'expired';
        }
        if (! empty($subscription['auto_resume_date'])) {
            return 'paused';
        }
        if (! empty($subscription['billing_issues_detected_at'])) {
            return 'past_due';
        }
        $periodType = is_string($subscription['period_type'] ?? null) ? strtolower($subscription['period_type']) : '';
        if ($periodType === 'trial') {
            return 'trialing';
        }

        return 'active';
    }

    /**
     * @param  array<string,mixed>  $subscription
     * @return array<string,mixed>
     */
    public function normalizeSubscription(string $productId, array $subscription): array
    {
        $status = $this->normalizeSubscriptionStatus($subscription);
        $result = [
            'provider' => 'revenuecat',
            'subscriptionId' => self::getStoreTransactionId($subscription) ?? $productId,
            'productId' => $productId,
            'status' => $status,
            'isActive' => $status === 'active' || $status === 'trialing',
        ];
        $start = self::toMs(is_string($subscription['purchase_date'] ?? null) ? $subscription['purchase_date'] : null);
        if ($start !== null) {
            $result['currentPeriodStart'] = $start;
        }
        $end = self::getEffectiveExpiry($subscription);
        if ($end !== null) {
            $result['currentPeriodEnd'] = $end;
        }
        $result['willRenew'] = self::willSubscriptionRenew($subscription);
        $canceledAt = self::toMs(is_string($subscription['refunded_at'] ?? null) ? $subscription['refunded_at'] : null)
            ?? self::toMs(is_string($subscription['unsubscribe_detected_at'] ?? null) ? $subscription['unsubscribe_detected_at'] : null);
        if ($canceledAt !== null) {
            $result['canceledAt'] = $canceledAt;
        }
        $result['rawData'] = $subscription;

        return $result;
    }

    public static function constantTimeEquals(string $a, string $b): bool
    {
        $digestA = hash_hmac('sha256', $a, 'molecule-compare', true);
        $digestB = hash_hmac('sha256', $b, 'molecule-compare', true);

        return hash_equals($digestA, $digestB);
    }

    /** @return array{timestamp:string,signature:string}|null */
    public static function parseSignatureHeader(string $header): ?array
    {
        $parts = [];
        foreach (explode(',', $header) as $segment) {
            $index = strpos($segment, '=');
            if ($index === false || $index <= 0) {
                continue;
            }
            $parts[trim(substr($segment, 0, $index))] = trim(substr($segment, $index + 1));
        }

        $timestamp = $parts['t'] ?? '';
        $signature = $parts['v1'] ?? '';
        if ($timestamp === '' || $signature === '') {
            return null;
        }

        return ['timestamp' => $timestamp, 'signature' => $signature];
    }

    public static function verifyWebhookSignature(
        string $rawBody,
        string $header,
        string $secret,
        int $toleranceSeconds = self::DEFAULT_SIGNATURE_TOLERANCE_SECONDS,
        ?int $nowMs = null,
    ): bool {
        $parsed = self::parseSignatureHeader($header);
        if ($parsed === null) {
            return false;
        }

        if (! is_numeric($parsed['timestamp'])) {
            return false;
        }
        $timestampSeconds = (float) $parsed['timestamp'];
        if (! is_finite($timestampSeconds)) {
            return false;
        }

        $expected = hash_hmac('sha256', $parsed['timestamp'].'.'.$rawBody, $secret);
        if (! self::constantTimeEquals($expected, $parsed['signature'])) {
            return false;
        }

        $now = $nowMs ?? (int) floor(microtime(true) * 1000);

        return abs($now / 1000 - $timestampSeconds) <= $toleranceSeconds;
    }

    public static function verifyWebhookAuthorization(?string $header, string $expected): bool
    {
        if ($header === null || $header === '') {
            return false;
        }

        return self::constantTimeEquals($header, $expected);
    }

    /** @param array<string,mixed> $event */
    public static function mapEventType(array $event): string
    {
        $type = is_string($event['type'] ?? null) ? $event['type'] : '';
        if ($type === 'CANCELLATION') {
            return ($event['cancel_reason'] ?? null) === 'CUSTOMER_SUPPORT' ? 'refund' : 'unsubscribed';
        }

        return self::EVENT_TYPE_MAP[$type] ?? strtolower($type);
    }

    /** @param array<string,mixed> $event */
    public function mapEventStatus(array $event, ?int $nowMs = null): string
    {
        $type = is_string($event['type'] ?? null) ? $event['type'] : '';
        if ($type === 'CANCELLATION' && ($event['cancel_reason'] ?? null) === 'CUSTOMER_SUPPORT') {
            return 'canceled';
        }
        if ($type === 'EXPIRATION') {
            return 'expired';
        }
        if ($type === 'SUBSCRIPTION_PAUSED') {
            return 'paused';
        }
        if ($type === 'BILLING_ISSUE') {
            return 'past_due';
        }

        $expiresAtMs = $event['expiration_at_ms'] ?? null;
        $now = $nowMs ?? $this->nowMs();
        if ((is_int($expiresAtMs) || is_float($expiresAtMs)) && $expiresAtMs <= $now) {
            return 'expired';
        }

        $periodType = is_string($event['period_type'] ?? null) ? strtoupper($event['period_type']) : '';

        return $periodType === 'TRIAL' ? 'trialing' : 'active';
    }

    /** @param array<string,string|list<string>|null>|null $headers */
    public static function readHeader(?array $headers, string $name): ?string
    {
        if ($headers === null) {
            return null;
        }
        foreach ($headers as $key => $value) {
            if (strtolower($key) !== $name) {
                continue;
            }
            if (is_array($value)) {
                return $value[0] ?? null;
            }

            return is_string($value) ? $value : null;
        }

        return null;
    }

    /** @param array<string,string|list<string>|null>|null $headers */
    public function authenticateWebhook(string $rawBody, ?array $headers, ?int $nowMs = null): bool
    {
        $expectedAuthorization = $this->env('REVENUECAT_WEBHOOK_AUTHORIZATION');
        $signingSecret = $this->env('REVENUECAT_WEBHOOK_SIGNING_SECRET');

        if ($expectedAuthorization === '' && $signingSecret === '') {
            throw self::configNotConfigured('REVENUECAT_WEBHOOK_SIGNING_SECRET', 'RevenueCat webhook authentication');
        }

        if ($expectedAuthorization !== '') {
            $header = self::readHeader($headers, 'authorization');
            if (! self::verifyWebhookAuthorization($header, $expectedAuthorization)) {
                return false;
            }
        }

        if ($signingSecret !== '') {
            $header = self::readHeader($headers, self::REVENUECAT_SIGNATURE_HEADER);
            if ($header === null || $header === '') {
                return false;
            }
            $toleranceRaw = trim($this->env('REVENUECAT_WEBHOOK_TOLERANCE_SECONDS'));
            $toleranceSeconds = ($toleranceRaw !== '' && is_numeric($toleranceRaw) && (float) $toleranceRaw > 0)
                ? (int) $toleranceRaw
                : self::DEFAULT_SIGNATURE_TOLERANCE_SECONDS;

            if (! self::verifyWebhookSignature($rawBody, $header, $signingSecret, $toleranceSeconds, $nowMs ?? $this->nowMs())) {
                return false;
            }
        }

        return true;
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>|null
     */
    public function parseWebhookEvent(?array $body, ?int $nowMs = null): ?array
    {
        $event = is_array($body['event'] ?? null) ? $body['event'] : null;
        if ($event === null || ! is_string($event['type'] ?? null) || $event['type'] === '') {
            return null;
        }

        if ($event['type'] === 'TEST') {
            return ['type' => 'test'];
        }

        try {
            $env = is_string($event['environment'] ?? null) ? strtoupper($event['environment']) : '';
            $this->assertPurchaseEnvironmentAllowed($env === 'SANDBOX');
        } catch (Throwable) {
            return null;
        }

        $type = self::mapEventType($event);
        if (in_array($event['type'], self::NON_ENTITLEMENT_EVENT_TYPES, true)) {
            return ['type' => $type];
        }

        $status = $this->mapEventStatus($event, $nowMs);
        $expMs = $event['expiration_at_ms'] ?? null;
        $expiresAt = (is_int($expMs) || is_float($expMs)) && is_finite((float) $expMs) && abs((float) $expMs) <= self::MAX_DATE_MS
            ? self::isoFromMs((int) $expMs)
            : null;

        $subscription = [];
        $customerId = is_string($event['original_app_user_id'] ?? null)
            ? $event['original_app_user_id']
            : (is_string($event['app_user_id'] ?? null) ? $event['app_user_id'] : null);
        if ($customerId !== null) {
            $subscription['customerId'] = $customerId;
        }
        if (is_string($event['product_id'] ?? null)) {
            $subscription['productId'] = $event['product_id'];
        }
        if (is_array($event['entitlement_ids'] ?? null) && isset($event['entitlement_ids'][0]) && is_string($event['entitlement_ids'][0])) {
            $subscription['priceId'] = $event['entitlement_ids'][0];
        }
        if ($expiresAt !== null) {
            $subscription['expiresAt'] = $expiresAt;
        }
        $subscription['autoRenews'] = ! in_array($event['type'], self::NON_RENEWING_EVENT_TYPES, true);
        $subscription['status'] = $status;
        $subscription['isActive'] = $status === 'active' || $status === 'trialing';

        return [
            'type' => $type,
            'subscription' => $subscription,
        ];
    }

    /** @return array<string,mixed>|null */
    public function verifyReceipt(string $receipt, string $productId): ?array
    {
        try {
            $response = $this->getSubscriber($receipt);
            /** @var array<string,mixed> $subscriber */
            $subscriber = $response['subscriber'];

            $match = self::findSubscription($subscriber, $productId);
            if ($match === null) {
                return null;
            }

            $isSandbox = is_bool($match['subscription']['is_sandbox'] ?? null) ? $match['subscription']['is_sandbox'] : null;
            $this->assertPurchaseEnvironmentAllowed($isSandbox);

            if (! $this->isSubscriptionActive($match['subscription'])) {
                return null;
            }

            $result = [
                'productId' => $match['productId'],
            ];
            if (isset($match['entitlementId'])) {
                $result['priceId'] = $match['entitlementId'];
            }
            $txId = self::getStoreTransactionId($match['subscription']);
            if ($txId !== null) {
                $result['transactionId'] = $txId;
            }
            $expiry = self::getEffectiveExpiry($match['subscription']);
            $expiresAt = $expiry !== null ? self::toIsoExpires($expiry) : null;
            if ($expiresAt !== null) {
                $result['expiresAt'] = $expiresAt;
            }
            $result['autoRenews'] = self::willSubscriptionRenew($match['subscription']);

            $data = [
                'customerId' => is_string($subscriber['original_app_user_id'] ?? null) ? $subscriber['original_app_user_id'] : $receipt,
                'appUserId' => $receipt,
            ];
            if (isset($match['entitlementId'])) {
                $data['entitlementId'] = $match['entitlementId'];
            }
            $data['subscription'] = $match['subscription'];
            $result['data'] = $data;

            return $result;
        } catch (Throwable $error) {
            if (Payments::isConfigNotConfiguredError($error)) {
                throw $error;
            }

            return null;
        }
    }

    /** @return array<string,mixed>|null */
    public function handleWebhookEvent(mixed $req): ?array
    {
        try {
            $request = is_array($req) ? $req : (is_object($req) ? get_object_vars($req) : []);
            $rawBody = $request['rawBody'] ?? $request['body'] ?? null;
            if ($rawBody === null) {
                return null;
            }

            $bytes = is_string($rawBody) ? $rawBody : json_encode($rawBody, JSON_THROW_ON_ERROR);
            /** @var array<string,string|list<string>|null>|null $headers */
            $headers = is_array($request['headers'] ?? null) ? $request['headers'] : null;

            if (! $this->authenticateWebhook($bytes, $headers)) {
                return null;
            }

            $body = is_string($rawBody)
                ? json_decode($rawBody, true, flags: JSON_THROW_ON_ERROR)
                : $rawBody;

            return $this->parseWebhookEvent(is_array($body) ? $body : null);
        } catch (Throwable) {
            return null;
        }
    }

    private static function toMs(?string $value): ?int
    {
        if ($value === null || $value === '') {
            return null;
        }
        try {
            $dt = new DateTimeImmutable($value);
            $sec = $dt->getTimestamp();
            $ms = (int) $dt->format('v');

            return $sec * 1000 + $ms;
        } catch (Throwable) {
            return null;
        }
    }

    private static function toIsoExpires(int $ms): ?string
    {
        if (abs((float) $ms) > self::MAX_DATE_MS) {
            return null;
        }

        return self::isoFromMs($ms);
    }

    private static function isoFromMs(int $ms): string
    {
        $sec = intdiv($ms, 1000);
        $rem = $ms % 1000;
        if ($rem < 0) {
            $sec--;
            $rem += 1000;
        }
        $dt = (new DateTimeImmutable('@'.$sec))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').'.'.str_pad((string) $rem, 3, '0', STR_PAD_LEFT).'Z';
    }

    private function env(string $key): string
    {
        if ($this->environment !== null) {
            return $this->environment[$key] ?? '';
        }
        $value = $_ENV[$key] ?? getenv($key);

        return is_string($value) ? $value : '';
    }

    private function nowMs(): int
    {
        return $this->clock !== null ? ($this->clock)() : (int) floor(microtime(true) * 1000);
    }

    private static function configNotConfigured(string $key, string $capability): ConfigurationError
    {
        $meta = self::SECRET_META[$key] ?? null;

        return new ConfigurationError(implode(' ', array_filter([
            $key.' is not set — '.$capability.' is disabled.',
            $meta['description'] ?? null,
            $meta !== null ? 'Get it at '.$meta['helpUrl'].' and add it to api/.env.' : null,
        ])));
    }
}
