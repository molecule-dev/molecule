<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use Firebase\JWT\JWT;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use JsonException;
use Molecule\Core\ConfigurationError;
use Molecule\Core\Payments;
use RuntimeException;
use Throwable;

final class GooglePayments
{
    public const string DEFAULT_API_BASE_URL = 'https://androidpublisher.googleapis.com';

    public const string DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';

    public const string SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

    /** @var array<int,string> */
    private const array NOTIFICATION_TYPE_MAP = [
        1 => 'renewed',
        2 => 'renewed',
        3 => 'unsubscribed',
        4 => 'renewed',
        5 => 'on_hold',
        6 => 'grace_period',
        7 => 'renewed',
        8 => 'price_change',
        9 => 'deferred',
        10 => 'paused',
        11 => 'paused',
        12 => 'revoked',
        13 => 'expired',
    ];

    /** @var array<int,string> */
    private const array ONE_TIME_PRODUCT_TYPE_MAP = [
        1 => 'purchased',
        2 => 'canceled',
    ];

    /** @var list<string> */
    private const array ENTITLED_STATES = [
        'SUBSCRIPTION_STATE_ACTIVE',
        'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
        'SUBSCRIPTION_STATE_CANCELED',
    ];

    /** @var array<string,array{description:string,helpUrl:string}> */
    private const array SECRET_META = [
        'GOOGLE_API_SERVICE_KEY_OBJECT' => [
            'description' => 'Google service account key (JSON) — Create a service account with Android Publisher access in Google Cloud Console, create a JSON key, and paste the full JSON.',
            'helpUrl' => 'https://console.cloud.google.com/iam-admin/serviceaccounts',
        ],
        'GOOGLE_PLAY_PACKAGE_NAME' => [
            'description' => 'Google Play package name — Your Android application ID as published on Google Play (used to verify purchases).',
            'helpUrl' => '',
        ],
    ];

    public readonly string $providerName;

    public readonly string $verifyFlow;

    public readonly string $notificationFlow;

    private readonly ClientInterface $http;

    private readonly string $apiBaseUrl;

    private readonly string $tokenUrl;

    /** @var array{raw:string,parsed:array<string,mixed>}|null */
    private ?array $cachedServiceKey = null;

    /** @var array{cacheKey:string,token:string,expiresAt:int}|null */
    private ?array $cachedAccessToken = null;

    /**
     * @param  array<string,string>|null  $environment
     * @param  (Closure(): int)|null  $clock
     */
    public function __construct(
        ?ClientInterface $http = null,
        private readonly ?array $environment = null,
        private readonly ?Closure $clock = null,
        ?string $apiBaseUrl = null,
        ?string $tokenUrl = null,
    ) {
        $this->providerName = 'google';
        $this->verifyFlow = 'receipt';
        $this->notificationFlow = 'server-notification';
        $this->http = $http ?? new Client;
        $this->apiBaseUrl = rtrim($apiBaseUrl ?? self::DEFAULT_API_BASE_URL, '/');
        $this->tokenUrl = $tokenUrl ?? self::DEFAULT_TOKEN_URL;
    }

    /** @return array<string,mixed> */
    public function verifySubscription(string $productId, string $purchaseToken): array
    {
        $this->getServiceKeyObject();
        $packageName = $this->requirePackageName();
        $path = '/androidpublisher/v3/applications/'.rawurlencode($packageName).'/purchases/subscriptionsv2/tokens/'.rawurlencode($purchaseToken);

        return $this->apiRequest('GET', $path);
    }

    /** @return array<string,mixed> */
    public function verifyProduct(string $productId, string $purchaseToken): array
    {
        $this->getServiceKeyObject();
        $packageName = $this->requirePackageName();
        $path = '/androidpublisher/v3/applications/'.rawurlencode($packageName).'/purchases/products/'.rawurlencode($productId).'/tokens/'.rawurlencode($purchaseToken);

        return $this->apiRequest('GET', $path);
    }

    public function acknowledgeSubscription(string $productId, string $purchaseToken): void
    {
        $this->getServiceKeyObject();
        $packageName = $this->requirePackageName();
        $path = '/androidpublisher/v3/applications/'.rawurlencode($packageName).'/purchases/subscriptions/'.rawurlencode($productId).'/tokens/'.rawurlencode($purchaseToken).':acknowledge';
        $this->apiRequest('POST', $path, []);
    }

    public function acknowledgeProduct(string $productId, string $purchaseToken): void
    {
        $this->getServiceKeyObject();
        $packageName = $this->requirePackageName();
        $path = '/androidpublisher/v3/applications/'.rawurlencode($packageName).'/purchases/products/'.rawurlencode($productId).'/tokens/'.rawurlencode($purchaseToken).':acknowledge';
        $this->apiRequest('POST', $path, []);
    }

    /** @param array<string,mixed>|null $subscription */
    public static function isSubscriptionActive(?array $subscription): bool
    {
        if ($subscription === null) {
            return false;
        }
        $state = is_string($subscription['subscriptionState'] ?? null) ? $subscription['subscriptionState'] : '';

        return in_array($state, ['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD'], true);
    }

    /**
     * @param  array<string,mixed>  $subscription
     * @return array<string,mixed>
     */
    public static function normalizeSubscription(array $subscription, string $productId): array
    {
        $stateMap = [
            'SUBSCRIPTION_STATE_PENDING' => 'pending',
            'SUBSCRIPTION_STATE_ACTIVE' => 'active',
            'SUBSCRIPTION_STATE_PAUSED' => 'paused',
            'SUBSCRIPTION_STATE_IN_GRACE_PERIOD' => 'active',
            'SUBSCRIPTION_STATE_ON_HOLD' => 'past_due',
            'SUBSCRIPTION_STATE_CANCELED' => 'canceled',
            'SUBSCRIPTION_STATE_EXPIRED' => 'expired',
        ];

        $lineItem = self::findLineItem($subscription, $productId);
        $state = is_string($subscription['subscriptionState'] ?? null) ? $subscription['subscriptionState'] : '';
        $expiryTime = is_string($lineItem['expiryTime'] ?? null) ? self::parseIsoMs($lineItem['expiryTime']) : null;
        $startTime = is_string($subscription['startTime'] ?? null) ? self::parseIsoMs($subscription['startTime']) : null;

        $canceledContext = is_array($subscription['canceledStateContext'] ?? null) ? $subscription['canceledStateContext'] : [];
        $userCancel = is_array($canceledContext['userInitiatedCancellation'] ?? null) ? $canceledContext['userInitiatedCancellation'] : [];
        $canceledAt = is_string($userCancel['cancelTime'] ?? null) ? self::parseIsoMs($userCancel['cancelTime']) : null;

        $autoPlan = is_array($lineItem['autoRenewingPlan'] ?? null) ? $lineItem['autoRenewingPlan'] : [];

        $result = [
            'provider' => 'google',
            'subscriptionId' => is_string($lineItem['latestSuccessfulOrderId'] ?? null) ? $lineItem['latestSuccessfulOrderId'] : '',
            'productId' => $productId,
            'status' => $stateMap[$state] ?? 'unknown',
            'isActive' => self::isSubscriptionActive($subscription),
        ];
        if ($startTime !== null) {
            $result['currentPeriodStart'] = $startTime;
        }
        if ($expiryTime !== null) {
            $result['currentPeriodEnd'] = $expiryTime;
        }
        $result['willRenew'] = ! empty($autoPlan['autoRenewEnabled']);
        if ($canceledAt !== null) {
            $result['canceledAt'] = $canceledAt;
        }
        $result['rawData'] = $subscription;

        return $result;
    }

    /** @return array<string,mixed>|null */
    public function verifyPurchase(string $receipt, string $productId): ?array
    {
        try {
            $subscription = $this->verifySubscription($productId, $receipt);
            if ($subscription === []) {
                return null;
            }

            $lineItem = self::findLineItem($subscription, $productId);
            $state = is_string($subscription['subscriptionState'] ?? null) ? $subscription['subscriptionState'] : '';
            $expiresAt = self::expiryTime(is_string($lineItem['expiryTime'] ?? null) ? $lineItem['expiryTime'] : null);
            $transactionId = self::subscriptionOrderId(
                $subscription,
                is_string($lineItem['latestSuccessfulOrderId'] ?? null) ? $lineItem['latestSuccessfulOrderId'] : null,
            );

            if (
                $lineItem === null ||
                $state === '' ||
                ! in_array($state, self::ENTITLED_STATES, true) ||
                $transactionId === null ||
                $expiresAt === null ||
                $expiresAt <= $this->nowMs()
            ) {
                return null;
            }

            $autoPlan = is_array($lineItem['autoRenewingPlan'] ?? null) ? $lineItem['autoRenewingPlan'] : [];
            $verified = [
                'productId' => $productId,
                'transactionId' => $transactionId,
                'expiresAt' => self::isoFromMs($expiresAt),
                'autoRenews' => ($autoPlan['autoRenewEnabled'] ?? null) === true,
                'data' => [
                    'customerId' => hash('sha256', $receipt),
                    'subscriptionState' => $state,
                ],
            ];

            if (($subscription['acknowledgementState'] ?? null) !== 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED') {
                try {
                    $this->acknowledgeSubscription($productId, $receipt);
                } catch (Throwable) {
                    // Non-fatal
                }
            }

            return $verified;
        } catch (Throwable $error) {
            if (Payments::isConfigNotConfiguredError($error)) {
                throw $error;
            }

            return null;
        }
    }

    /** @return array<string,mixed>|null */
    public function parseNotification(mixed $body): ?array
    {
        try {
            if (! self::isAssoc($body)) {
                return null;
            }
            $message = self::isAssoc($body['message'] ?? null) ? $body['message'] : null;
            if ($message === null || ! isset($message['data']) || $message['data'] === '') {
                return null;
            }

            if (is_string($message['data'])) {
                $decodedStr = base64_decode($message['data'], false);
                $data = json_decode($decodedStr, true, flags: JSON_THROW_ON_ERROR);
            } else {
                $data = $message['data'];
            }

            if (! self::isRtdnData($data)) {
                return null;
            }
            /** @var array<string,mixed> $data */
            if (isset($data['testNotification'])) {
                return null;
            }

            if (array_key_exists('packageName', $data) && $data['packageName'] !== $this->env('GOOGLE_PLAY_PACKAGE_NAME')) {
                return null;
            }

            if (isset($data['voidedPurchaseNotification']) && is_array($data['voidedPurchaseNotification'])) {
                return self::parseVoidedPurchaseNotification($data['voidedPurchaseNotification']);
            }

            if (isset($data['oneTimeProductNotification']) && is_array($data['oneTimeProductNotification'])) {
                return $this->parseOneTimeProductNotification($data['oneTimeProductNotification']);
            }

            $notification = is_array($data['subscriptionNotification'] ?? null) ? $data['subscriptionNotification'] : null;
            if ($notification === null) {
                return null;
            }

            $notificationType = is_int($notification['notificationType'] ?? null) ? $notification['notificationType'] : null;
            $type = $notificationType !== null ? (self::NOTIFICATION_TYPE_MAP[$notificationType] ?? null) : null;
            $purchaseToken = is_string($notification['purchaseToken'] ?? null) ? $notification['purchaseToken'] : '';
            $subscriptionId = is_string($notification['subscriptionId'] ?? null) ? $notification['subscriptionId'] : '';

            if ($type === null || $purchaseToken === '' || $subscriptionId === '') {
                return null;
            }

            try {
                $subscription = $this->verifySubscription($subscriptionId, $purchaseToken);
            } catch (Throwable) {
                return null;
            }

            if ($subscription === []) {
                return null;
            }

            $lineItem = self::findLineItem($subscription, $subscriptionId);
            $transactionId = self::subscriptionOrderId(
                $subscription,
                is_string($lineItem['latestSuccessfulOrderId'] ?? null) ? $lineItem['latestSuccessfulOrderId'] : null,
            );
            if ($lineItem === null || $transactionId === null) {
                return null;
            }

            $expiresAt = self::expiryTime(is_string($lineItem['expiryTime'] ?? null) ? $lineItem['expiryTime'] : null);
            $state = is_string($subscription['subscriptionState'] ?? null) ? $subscription['subscriptionState'] : '';
            $entitled = in_array($state, self::ENTITLED_STATES, true) && $expiresAt !== null && $expiresAt > $this->nowMs();
            $terminal = $type === 'revoked' || $type === 'expired';
            if ($terminal === $entitled) {
                return null;
            }

            $autoPlan = is_array($lineItem['autoRenewingPlan'] ?? null) ? $lineItem['autoRenewingPlan'] : [];
            $parsed = [
                'transactionId' => $transactionId,
                'productId' => $subscriptionId,
                'customerId' => hash('sha256', $purchaseToken),
                'type' => $type,
            ];
            if ($expiresAt !== null) {
                $parsed['expiresAt'] = self::isoFromMs($expiresAt);
            }
            $parsed['autoRenews'] = ($autoPlan['autoRenewEnabled'] ?? null) === true;

            return $parsed;
        } catch (Throwable) {
            return null;
        }
    }

    /**
     * @param  array<string,mixed>  $notification
     * @return array<string,mixed>|null
     */
    private function parseOneTimeProductNotification(array $notification): ?array
    {
        $notificationType = is_int($notification['notificationType'] ?? null) ? $notification['notificationType'] : null;
        $type = $notificationType !== null ? (self::ONE_TIME_PRODUCT_TYPE_MAP[$notificationType] ?? null) : null;
        $purchaseToken = is_string($notification['purchaseToken'] ?? null) ? $notification['purchaseToken'] : '';
        $sku = is_string($notification['sku'] ?? null) ? $notification['sku'] : '';

        if ($type === null || $purchaseToken === '' || $sku === '') {
            return null;
        }

        try {
            $purchase = $this->verifyProduct($sku, $purchaseToken);
        } catch (Throwable) {
            return null;
        }

        $orderId = is_string($purchase['orderId'] ?? null) ? $purchase['orderId'] : '';
        $expectedState = $type === 'purchased' ? 0 : 1;
        if ($orderId === '' || ($purchase['purchaseState'] ?? null) !== $expectedState) {
            return null;
        }

        if ($type === 'purchased' && ($purchase['acknowledgementState'] ?? null) !== 1) {
            try {
                $this->acknowledgeProduct($sku, $purchaseToken);
            } catch (Throwable) {
                // Non-fatal
            }
        }

        return [
            'transactionId' => $orderId,
            'productId' => $sku,
            'type' => $type,
        ];
    }

    /**
     * @param  array<string,mixed>  $notification
     * @return array<string,mixed>|null
     */
    private static function parseVoidedPurchaseNotification(array $notification): ?array
    {
        $orderId = is_string($notification['orderId'] ?? null) ? $notification['orderId'] : '';
        $purchaseToken = is_string($notification['purchaseToken'] ?? null) ? $notification['purchaseToken'] : '';
        if ($orderId === '' || $purchaseToken === '') {
            return null;
        }

        return [
            'transactionId' => $orderId,
            'type' => 'refund',
        ];
    }

    /** @return array<string,mixed> */
    private function getServiceKeyObject(): array
    {
        $raw = $this->env('GOOGLE_API_SERVICE_KEY_OBJECT');
        if ($raw === '') {
            throw self::configNotConfigured('GOOGLE_API_SERVICE_KEY_OBJECT', 'payments');
        }
        if ($this->cachedServiceKey !== null && $this->cachedServiceKey['raw'] === $raw) {
            return $this->cachedServiceKey['parsed'];
        }
        try {
            $parsed = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
            if (! is_array($parsed)) {
                throw new RuntimeException('Not an object');
            }
            /** @var array<string,mixed> $parsed */
            $this->cachedServiceKey = ['raw' => $raw, 'parsed' => $parsed];

            return $parsed;
        } catch (JsonException|RuntimeException) {
            throw new RuntimeException('Error parsing Google API service key object: GOOGLE_API_SERVICE_KEY_OBJECT is set but is not valid JSON.');
        }
    }

    private function requirePackageName(): string
    {
        $name = $this->env('GOOGLE_PLAY_PACKAGE_NAME');
        if ($name === '') {
            throw self::configNotConfigured('GOOGLE_PLAY_PACKAGE_NAME', 'payments');
        }

        return $name;
    }

    private function getAccessToken(): string
    {
        $keyObj = $this->getServiceKeyObject();
        $email = is_string($keyObj['client_email'] ?? null) ? $keyObj['client_email'] : '';
        $privateKey = is_string($keyObj['private_key'] ?? null) ? $keyObj['private_key'] : '';
        $cacheKey = hash('sha256', $email."\0".$privateKey."\0".$this->tokenUrl);

        if ($this->cachedAccessToken !== null && $this->cachedAccessToken['cacheKey'] === $cacheKey && $this->nowMs() < $this->cachedAccessToken['expiresAt'] - 60000) {
            return $this->cachedAccessToken['token'];
        }

        $nowSec = intdiv($this->nowMs(), 1000);
        $assertion = JWT::encode([
            'iss' => $email,
            'scope' => self::SCOPE,
            'aud' => $this->tokenUrl,
            'iat' => $nowSec,
            'exp' => $nowSec + 3600,
        ], $privateKey, 'RS256');

        $res = $this->http->request('POST', $this->tokenUrl, [
            'headers' => ['Content-Type' => 'application/x-www-form-urlencoded'],
            'body' => http_build_query([
                'grant_type' => 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                'assertion' => $assertion,
            ], '', '&', PHP_QUERY_RFC3986),
            'http_errors' => false,
        ]);

        $status = $res->getStatusCode();
        $body = json_decode((string) $res->getBody(), true);
        if ($status < 200 || $status >= 300 || ! is_array($body) || ! is_string($body['access_token'] ?? null)) {
            throw new RuntimeException("Google OAuth token request failed ({$status})");
        }

        $expiresIn = (is_int($body['expires_in'] ?? null) || is_float($body['expires_in'] ?? null)) ? (int) $body['expires_in'] : 3600;
        $this->cachedAccessToken = [
            'cacheKey' => $cacheKey,
            'token' => $body['access_token'],
            'expiresAt' => $this->nowMs() + $expiresIn * 1000,
        ];

        return $body['access_token'];
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>
     */
    private function apiRequest(string $method, string $path, ?array $body = null): array
    {
        $token = $this->getAccessToken();
        $headers = [
            'Authorization' => 'Bearer '.$token,
            'Accept' => 'application/json',
        ];
        $options = [
            'headers' => $headers,
            'http_errors' => false,
        ];
        if ($body !== null) {
            $options['headers']['Content-Type'] = 'application/json';
            $options['body'] = json_encode($body === [] ? new \stdClass : $body, JSON_THROW_ON_ERROR);
        }

        $res = $this->http->request($method, $this->apiBaseUrl.$path, $options);
        $status = $res->getStatusCode();
        $raw = (string) $res->getBody();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("Google Play API request failed ({$status})");
        }
        if ($raw === '') {
            return [];
        }
        $decoded = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);

        /** @var array<string,mixed> $result */
        $result = is_array($decoded) ? $decoded : [];

        return $result;
    }

    /**
     * @param  array<string,mixed>  $subscription
     * @return array<string,mixed>|null
     */
    private static function findLineItem(array $subscription, string $productId): ?array
    {
        $items = is_array($subscription['lineItems'] ?? null) ? $subscription['lineItems'] : [];
        foreach ($items as $item) {
            if (is_array($item) && ($item['productId'] ?? null) === $productId) {
                /** @var array<string,mixed> $item */
                return $item;
            }
        }

        return null;
    }

    /** @param array<string,mixed> $subscription */
    private static function subscriptionOrderId(array $subscription, ?string $latestOrder): ?string
    {
        if ($latestOrder !== null && $latestOrder !== '') {
            return $latestOrder;
        }
        if (is_string($subscription['latestOrderId'] ?? null) && $subscription['latestOrderId'] !== '') {
            return $subscription['latestOrderId'];
        }

        return null;
    }

    private static function expiryTime(?string $value): ?int
    {
        if ($value === null || preg_match('/(?:Z|[+-]\d{2}:\d{2})$/D', $value) !== 1) {
            return null;
        }

        return self::parseIsoMs($value);
    }

    private static function isAssoc(mixed $value): bool
    {
        return is_array($value) && ($value === [] || ! array_is_list($value));
    }

    /** @param array<string,string> $fields */
    private static function matchesFields(mixed $value, array $fields): bool
    {
        if ($value === null) {
            return true;
        }
        if (! self::isAssoc($value)) {
            return false;
        }
        /** @var array<string,mixed> $record */
        $record = $value;
        foreach ($fields as $key => $kind) {
            if (! array_key_exists($key, $record)) {
                continue;
            }
            $v = $record[$key];
            if ($kind === 'string' && ! is_string($v)) {
                return false;
            }
            if ($kind === 'number' && ! is_int($v) && ! is_float($v)) {
                return false;
            }
        }

        return true;
    }

    private static function isRtdnData(mixed $value): bool
    {
        if (! self::isAssoc($value)) {
            return false;
        }
        /** @var array<string,mixed> $value */

        return self::matchesFields($value['subscriptionNotification'] ?? null, [
            'notificationType' => 'number',
            'purchaseToken' => 'string',
            'subscriptionId' => 'string',
        ]) && self::matchesFields($value['oneTimeProductNotification'] ?? null, [
            'version' => 'string',
            'notificationType' => 'number',
            'purchaseToken' => 'string',
            'sku' => 'string',
        ]) && self::matchesFields($value['voidedPurchaseNotification'] ?? null, [
            'purchaseToken' => 'string',
            'orderId' => 'string',
            'productType' => 'number',
            'refundType' => 'number',
        ]) && self::matchesFields($value['testNotification'] ?? null, [
            'version' => 'string',
        ]) && self::matchesFields($value, [
            'packageName' => 'string',
            'eventTimeMillis' => 'string',
        ]);
    }

    private static function parseIsoMs(?string $value): ?int
    {
        if ($value === null || $value === '') {
            return null;
        }
        try {
            $dt = new DateTimeImmutable($value);

            return $dt->getTimestamp() * 1000 + (int) $dt->format('v');
        } catch (Throwable) {
            return null;
        }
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
        $help = ($meta !== null && $meta['helpUrl'] !== '') ? 'Get it at '.$meta['helpUrl'].' and add it to api/.env.' : null;

        return new ConfigurationError(implode(' ', array_filter([
            $key.' is not set — '.$capability.' is disabled.',
            $meta['description'] ?? null,
            $help,
        ])));
    }
}
