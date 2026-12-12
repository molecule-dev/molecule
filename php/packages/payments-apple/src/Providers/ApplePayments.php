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

final readonly class ApplePayments
{
    public const string VERIFY_RECEIPT_PRODUCTION_URL = 'https://buy.itunes.apple.com/verifyReceipt';

    public const string VERIFY_RECEIPT_SANDBOX_URL = 'https://sandbox.itunes.apple.com/verifyReceipt';

    private const float MAX_DATE_MS = 8.64e15;

    /** @var array<int,string> */
    private const array APPLE_STATUS_DESCRIPTIONS = [
        21000 => 'The request to Apple was not a valid JSON POST (malformed request).',
        21002 => 'The receipt data was malformed or missing.',
        21003 => 'The receipt could not be authenticated — not a genuine App Store receipt.',
        21004 => 'The shared secret does not match Apple’s records — APPLE_SHARED_SECRET is missing or wrong (App Store Connect → App Information → App-Specific Shared Secret).',
        21005 => 'Apple’s receipt server is temporarily unavailable — retry later.',
        21006 => 'The receipt is valid but the subscription has expired.',
        21007 => 'This is a SANDBOX receipt sent to the production endpoint (rejected unless APPLE_ALLOW_SANDBOX_RECEIPTS=true, for local/CI testing only).',
        21008 => 'This is a PRODUCTION receipt sent to the sandbox endpoint.',
        21009 => 'Internal Apple data access error — retry later.',
        21010 => 'The user account cannot be found or has been deleted.',
    ];

    /** @var array<string,string> */
    private const array EVENT_TYPES = [
        'SUBSCRIBED' => 'renewed',
        'DID_RENEW' => 'renewed',
        'DID_CHANGE_RENEWAL_STATUS' => 'renewed',
        'DID_CHANGE_RENEWAL_PREF' => 'renewed',
        'OFFER_REDEEMED' => 'renewed',
        'PRICE_INCREASE' => 'renewed',
        'RENEWAL_EXTENDED' => 'renewed',
        'REFUND_REVERSED' => 'renewed',
        'INITIAL_BUY' => 'renewed',
        'INTERACTIVE_RENEWAL' => 'renewed',
        'DID_RECOVER' => 'renewed',
        'PRICE_INCREASE_CONSENT' => 'renewed',
        'DID_FAIL_TO_RENEW' => 'expired',
        'EXPIRED' => 'expired',
        'GRACE_PERIOD_EXPIRED' => 'expired',
        'CANCEL' => 'canceled',
        'REFUND' => 'refund',
        'REVOKE' => 'canceled',
    ];

    /** @var array<string,array{description:string,helpUrl:string}> */
    private const array SECRET_META = [
        'APPLE_SHARED_SECRET' => [
            'description' => 'Apple app-specific shared secret — App Store Connect → your app → App Information → App-Specific Shared Secret (for receipt validation).',
            'helpUrl' => 'https://appstoreconnect.apple.com/',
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
        private string $productionUrl = self::VERIFY_RECEIPT_PRODUCTION_URL,
        private string $sandboxUrl = self::VERIFY_RECEIPT_SANDBOX_URL,
    ) {
        $this->providerName = 'apple';
        $this->verifyFlow = 'receipt';
        $this->notificationFlow = 'server-notification';
        $this->http = $http ?? new Client;
    }

    /** @return array<string,mixed> */
    public function verifyReceiptRaw(string $receiptData, bool $useSandbox = false): array
    {
        $sharedSecret = $this->env('APPLE_SHARED_SECRET');
        if ($sharedSecret === '') {
            throw self::configNotConfigured('APPLE_SHARED_SECRET', 'payments');
        }

        $allowSandbox = $this->env('APPLE_ALLOW_SANDBOX_RECEIPTS') === 'true';
        if ($useSandbox && ! $allowSandbox) {
            throw new RuntimeException('Sandbox receipts are not accepted.');
        }

        $endpoint = $useSandbox ? $this->sandboxUrl : $this->productionUrl;
        $response = $this->http->request('POST', $endpoint, [
            'headers' => ['Content-Type' => 'application/json', 'Accept' => 'application/json'],
            'body' => json_encode([
                'receipt-data' => $receiptData,
                'password' => $sharedSecret,
                'exclude-old-transactions' => true,
            ], JSON_THROW_ON_ERROR),
            'http_errors' => false,
        ]);

        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("Apple verifyReceipt HTTP error ({$status})");
        }

        $data = json_decode((string) $response->getBody(), true, flags: JSON_THROW_ON_ERROR);
        if (! is_array($data)) {
            throw new RuntimeException('Apple verifyReceipt returned invalid JSON.');
        }

        if (($data['status'] ?? null) === 21007 && ! $useSandbox) {
            if (! $allowSandbox) {
                throw new RuntimeException('Sandbox receipts are not accepted.');
            }

            return $this->verifyReceiptRaw($receiptData, true);
        }

        if (($data['environment'] ?? null) === 'Sandbox' && ! $allowSandbox) {
            throw new RuntimeException('Sandbox receipts are not accepted.');
        }

        $bundleId = $this->env('APPLE_IAP_BUNDLE_ID');
        $receipt = is_array($data['receipt'] ?? null) ? $data['receipt'] : [];
        if (($data['status'] ?? null) === 0 && $bundleId !== '' && ($receipt['bundle_id'] ?? null) !== $bundleId) {
            throw new RuntimeException('Receipt belongs to another App Store bundle.');
        }

        /** @var array<string,mixed> $data */
        return $data;
    }

    public static function describeAppleStatus(int $status): string
    {
        return self::APPLE_STATUS_DESCRIPTIONS[$status] ?? 'Unrecognized Apple verifyReceipt status.';
    }

    public static function subscriptionEvent(string $event): string
    {
        return self::EVENT_TYPES[$event] ?? strtolower($event);
    }

    /**
     * @param  array<string,mixed>  $response
     * @return array<string,mixed>|null
     */
    public static function getLatestSubscription(array $response): ?array
    {
        $receipt = is_array($response['receipt'] ?? null) ? $response['receipt'] : [];
        $subscriptions = is_array($response['latest_receipt_info'] ?? null)
            ? $response['latest_receipt_info']
            : (is_array($receipt['in_app'] ?? null) ? $receipt['in_app'] : []);

        $latest = null;
        $latestExpires = null;
        foreach ($subscriptions as $current) {
            if (! is_array($current)) {
                continue;
            }
            $currentExpires = self::parseAppleTimestamp(is_string($current['expires_date_ms'] ?? null) ? $current['expires_date_ms'] : null);
            if ($currentExpires === null) {
                continue;
            }
            if ($latest === null || $currentExpires > $latestExpires) {
                /** @var array<string,mixed> $current */
                $latest = $current;
                $latestExpires = $currentExpires;
            }
        }

        return $latest;
    }

    /** @param array<string,mixed>|null $subscription */
    public function isSubscriptionActive(?array $subscription): bool
    {
        if ($subscription === null || empty($subscription['expires_date_ms'])) {
            return false;
        }
        if (! empty($subscription['cancellation_date']) || ! empty($subscription['cancellation_date_ms'])) {
            return false;
        }
        $expiresAt = self::parseAppleTimestamp(is_string($subscription['expires_date_ms']) ? $subscription['expires_date_ms'] : null);

        return $expiresAt !== null && $expiresAt > $this->nowMs();
    }

    /** @param array<string,mixed> $response */
    public static function getAutoRenewStatus(array $response, string $originalTransactionId): ?bool
    {
        $renewals = is_array($response['pending_renewal_info'] ?? null) ? $response['pending_renewal_info'] : [];
        foreach ($renewals as $renewal) {
            if (! is_array($renewal) || ($renewal['original_transaction_id'] ?? null) !== $originalTransactionId) {
                continue;
            }
            if (($renewal['auto_renew_status'] ?? null) === '1') {
                return true;
            }
            if (($renewal['auto_renew_status'] ?? null) === '0') {
                return false;
            }
        }

        return null;
    }

    /**
     * @param  array<string,mixed>  $subscription
     * @param  array<string,mixed>|null  $renewalResponse
     * @return array<string,mixed>
     */
    public function normalizeSubscription(array $subscription, ?array $renewalResponse = null): array
    {
        $expiresAt = self::parseAppleTimestamp(is_string($subscription['expires_date_ms'] ?? null) ? $subscription['expires_date_ms'] : null) ?? 0;
        $purchasedAt = self::parseAppleTimestamp(is_string($subscription['purchase_date_ms'] ?? null) ? $subscription['purchase_date_ms'] : null);
        $canceledAt = self::parseAppleTimestamp(is_string($subscription['cancellation_date_ms'] ?? null) ? $subscription['cancellation_date_ms'] : null);
        $isActive = $this->isSubscriptionActive($subscription);
        $canceled = ! empty($subscription['cancellation_date']) || ! empty($subscription['cancellation_date_ms']);
        $isTrial = ($subscription['is_trial_period'] ?? null) === 'true';

        $origTxId = (string) ($subscription['original_transaction_id'] ?? '');
        $willRenew = ($renewalResponse !== null ? self::getAutoRenewStatus($renewalResponse, $origTxId) : null) ?? $isActive;

        $result = [
            'provider' => 'apple',
            'subscriptionId' => $origTxId,
            'productId' => (string) ($subscription['product_id'] ?? ''),
            'status' => $canceled ? 'canceled' : ($isActive ? ($isTrial ? 'trialing' : 'active') : 'expired'),
            'isActive' => $isActive,
        ];
        if ($purchasedAt !== null) {
            $result['currentPeriodStart'] = $purchasedAt;
        }
        $result['currentPeriodEnd'] = $expiresAt;
        $result['willRenew'] = $willRenew;
        if ($canceledAt !== null) {
            $result['canceledAt'] = $canceledAt;
        }
        $result['rawData'] = $subscription;

        return $result;
    }

    /** @return array<string,mixed>|null */
    public function verifyReceipt(string $receipt, string $productId): ?array
    {
        try {
            $response = $this->verifyReceiptRaw($receipt);
            if (($response['status'] ?? null) !== 0) {
                return null;
            }

            $subscription = self::getLatestSubscription($response);
            if ($subscription === null || ($subscription['product_id'] ?? null) !== $productId) {
                return null;
            }

            if (! $this->isSubscriptionActive($subscription)) {
                return null;
            }

            $origTxId = (string) ($subscription['original_transaction_id'] ?? '');
            $autoRenews = self::getAutoRenewStatus($response, $origTxId) ?? $this->isSubscriptionActive($subscription);

            $result = [
                'productId' => (string) $subscription['product_id'],
                'transactionId' => $origTxId,
            ];
            $expiresIso = self::toIsoExpires(is_string($subscription['expires_date_ms'] ?? null) ? $subscription['expires_date_ms'] : null);
            if ($expiresIso !== null) {
                $result['expiresAt'] = $expiresIso;
            }
            $result['autoRenews'] = $autoRenews;
            $result['data'] = $subscription;

            return $result;
        } catch (Throwable $error) {
            if (Payments::isConfigNotConfiguredError($error)) {
                throw $error;
            }

            return null;
        }
    }

    /** @return array<string,mixed>|null */
    public function parseV2Notification(string $signedPayload, ?string $trustedRootDer = null): ?array
    {
        $nowSec = intdiv($this->nowMs(), 1000);
        try {
            $payload = AppleJws::decodeAndVerify($signedPayload, $trustedRootDer, $nowSec);
        } catch (Throwable) {
            return null;
        }

        $notificationType = is_string($payload['notificationType'] ?? null) ? $payload['notificationType'] : '';
        if ($notificationType === '' || $notificationType === 'TEST' || $notificationType === 'CONSUMPTION_REQUEST') {
            return null;
        }

        $data = is_array($payload['data'] ?? null) ? $payload['data'] : [];
        $signedTransactionInfo = is_string($data['signedTransactionInfo'] ?? null) ? $data['signedTransactionInfo'] : '';
        if ($signedTransactionInfo === '') {
            return null;
        }

        $bundle = $this->env('APPLE_IAP_BUNDLE_ID');
        $environment = is_string($data['environment'] ?? null) ? $data['environment'] : null;
        if ($bundle === '' || ($data['bundleId'] ?? null) !== $bundle) {
            return null;
        }
        if (
            $environment !== 'Production' &&
            ($environment !== 'Sandbox' || $this->env('APPLE_ALLOW_SANDBOX_RECEIPTS') !== 'true')
        ) {
            return null;
        }

        try {
            $transactionInfo = AppleJws::decodeAndVerify($signedTransactionInfo, $trustedRootDer, $nowSec);
        } catch (Throwable) {
            return null;
        }

        if (($transactionInfo['bundleId'] ?? null) !== $bundle || ($transactionInfo['environment'] ?? null) !== $environment) {
            return null;
        }

        $transactionId = (is_string($transactionInfo['originalTransactionId'] ?? null) && $transactionInfo['originalTransactionId'] !== '')
            ? $transactionInfo['originalTransactionId']
            : (is_string($transactionInfo['transactionId'] ?? null) ? $transactionInfo['transactionId'] : '');
        $productId = is_string($transactionInfo['productId'] ?? null) ? $transactionInfo['productId'] : '';
        if ($transactionId === '' || $productId === '') {
            return null;
        }

        $type = self::subscriptionEvent($notificationType);
        $expires = $transactionInfo['expiresDate'] ?? null;
        $hasExpiry = (is_int($expires) || is_float($expires)) && is_finite((float) $expires) && abs((float) $expires) <= self::MAX_DATE_MS;
        $now = $this->nowMs();
        $hasRevocation = ! empty($transactionInfo['revocationDate']);

        if (
            ($type === 'renewed' && (! $hasExpiry || $expires <= $now || $hasRevocation)) ||
            ($type === 'expired' && $hasExpiry && $expires > $now)
        ) {
            return null;
        }

        $autoRenews = null;
        if (is_string($data['signedRenewalInfo'] ?? null) && $data['signedRenewalInfo'] !== '') {
            try {
                $renewalInfo = AppleJws::decodeAndVerify($data['signedRenewalInfo'], $trustedRootDer, $nowSec);
                $rOrigTx = $renewalInfo['originalTransactionId'] ?? null;
                $rEnv = $renewalInfo['environment'] ?? null;
                $rStatus = $renewalInfo['autoRenewStatus'] ?? null;
                if (
                    ($rOrigTx === null || $rOrigTx === $transactionId) &&
                    ($rEnv === null || $rEnv === $environment) &&
                    ($rStatus === 0 || $rStatus === 1)
                ) {
                    $autoRenews = $rStatus === 1;
                }
            } catch (Throwable) {
                // Supplementary: ignore renewal verification failure
            }
        }

        $out = [
            'transactionId' => $transactionId,
            'productId' => $productId,
            'type' => $type,
        ];
        if ($hasExpiry) {
            $out['expiresAt'] = self::isoFromMs((int) $expires);
        }
        if ($autoRenews !== null) {
            $out['autoRenews'] = $autoRenews;
        }

        return $out;
    }

    /** @return array<string,mixed>|null */
    public function parseNotification(mixed $body, ?string $trustedRootDer = null): ?array
    {
        try {
            if (! is_array($body)) {
                return null;
            }

            if (is_string($body['signedPayload'] ?? null)) {
                return $this->parseV2Notification($body['signedPayload'], $trustedRootDer);
            }

            $notificationType = is_string($body['notification_type'] ?? null) ? $body['notification_type'] : '';
            if ($notificationType === '' || $notificationType === 'TEST' || $notificationType === 'CONSUMPTION_REQUEST') {
                return null;
            }

            $type = self::subscriptionEvent($notificationType);
            $unified = is_array($body['unified_receipt'] ?? null) ? $body['unified_receipt'] : [];
            $latestReceipt = is_string($unified['latest_receipt'] ?? null)
                ? $unified['latest_receipt']
                : (is_string($body['latest_receipt'] ?? null) ? $body['latest_receipt'] : '');

            if ($latestReceipt === '') {
                return null;
            }

            $verified = $this->verifyReceiptRaw($latestReceipt);
            if (($verified['status'] ?? null) !== 0) {
                return null;
            }

            $subscription = self::getLatestSubscription($verified);
            if ($subscription === null) {
                return null;
            }

            $active = $this->isSubscriptionActive($subscription);
            $canceled = ! empty($subscription['cancellation_date']) || ! empty($subscription['cancellation_date_ms']);
            $origTxId = is_string($subscription['original_transaction_id'] ?? null) ? $subscription['original_transaction_id'] : '';
            $prodId = is_string($subscription['product_id'] ?? null) ? $subscription['product_id'] : '';

            if (
                $origTxId === '' ||
                $prodId === '' ||
                ($type === 'renewed' && ! $active) ||
                ($type === 'expired' && $active) ||
                (($type === 'canceled' || $type === 'refund') && ! $canceled)
            ) {
                return null;
            }

            $out = [
                'transactionId' => $origTxId,
                'productId' => $prodId,
                'type' => $type,
            ];
            $expiresIso = self::toIsoExpires(is_string($subscription['expires_date_ms'] ?? null) ? $subscription['expires_date_ms'] : null);
            if ($expiresIso !== null) {
                $out['expiresAt'] = $expiresIso;
            }
            $autoRenews = self::getAutoRenewStatus($verified, $origTxId);
            if ($autoRenews !== null) {
                $out['autoRenews'] = $autoRenews;
            }

            return $out;
        } catch (Throwable) {
            return null;
        }
    }

    private static function parseAppleTimestamp(?string $value): ?int
    {
        if ($value === null || preg_match('/^\d{1,16}$/D', $value) !== 1) {
            return null;
        }

        return (int) $value;
    }

    private static function toIsoExpires(?string $expiresDateMs): ?string
    {
        if ($expiresDateMs === null || $expiresDateMs === '' || ! preg_match('/^-?\d+/', $expiresDateMs, $m)) {
            return null;
        }
        $ms = (int) $m[0];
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
