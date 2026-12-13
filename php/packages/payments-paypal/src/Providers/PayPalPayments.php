<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Bonds;
use Molecule\Core\ConfigurationError;
use Molecule\Core\Payments;
use Throwable;

final class PayPalPayments
{
    public const string DEFAULT_BASE_URL = 'https://api-m.sandbox.paypal.com';

    private const float MAX_DATE_MS = 8.64e15;

    /** @var array<string,array{description:string,helpUrl:string}> */
    private const array SECRET_META = [
        'PAYPAL_CLIENT_ID' => [
            'description' => 'PayPal REST app client ID — PayPal Developer Dashboard → Apps & Credentials → create (or select) a REST app in the Sandbox or Live tab; copy its Client ID.',
            'helpUrl' => 'https://developer.paypal.com/dashboard/applications/sandbox',
        ],
        'PAYPAL_CLIENT_SECRET' => [
            'description' => 'PayPal REST app secret — PayPal Developer Dashboard → Apps & Credentials → your REST app; copy the Secret (shown under the Client ID).',
            'helpUrl' => 'https://developer.paypal.com/dashboard/applications/sandbox',
        ],
        'PAYPAL_WEBHOOK_ID' => [
            'description' => 'PayPal webhook ID — PayPal Developer Dashboard → Apps & Credentials → your REST app → Add Webhook pointing at {apiUrl}/api/users/payment-notification/paypal, then copy its webhook ID. Required only for webhook signature verification.',
            'helpUrl' => 'https://developer.paypal.com/dashboard/applications/sandbox',
        ],
    ];

    public readonly string $providerName;

    public readonly string $verifyFlow;

    public readonly string $notificationFlow;

    private readonly ClientInterface $http;

    private readonly Payments $payments;

    /** @var array{key:string,token:string,expiresAt:int}|null */
    private ?array $cachedToken = null;

    /**
     * @param  array<string,string>|null  $environment
     * @param  (Closure(): int)|null  $clock
     */
    public function __construct(
        ?ClientInterface $http = null,
        private readonly ?Bonds $bonds = null,
        ?Payments $payments = null,
        private readonly ?array $environment = null,
        private readonly ?Closure $clock = null,
    ) {
        $this->providerName = 'paypal';
        $this->verifyFlow = 'subscription';
        $this->notificationFlow = 'webhook';
        $this->http = $http ?? new Client;
        $this->payments = $payments ?? new Payments($environment);
    }

    public function getBaseUrl(): string
    {
        $configured = $this->env('PAYPAL_BASE_URL');

        return rtrim($configured !== '' ? $configured : self::DEFAULT_BASE_URL, '/');
    }

    public function getAccessToken(): string
    {
        $clientId = $this->env('PAYPAL_CLIENT_ID');
        if ($clientId === '') {
            throw self::configNotConfigured('PAYPAL_CLIENT_ID', 'payments');
        }
        $clientSecret = $this->env('PAYPAL_CLIENT_SECRET');
        if ($clientSecret === '') {
            throw self::configNotConfigured('PAYPAL_CLIENT_SECRET', 'payments');
        }

        $baseUrl = $this->getBaseUrl();
        $cacheKey = $baseUrl.':'.$clientId;
        if ($this->cachedToken !== null && $this->cachedToken['key'] === $cacheKey && $this->nowMs() < $this->cachedToken['expiresAt'] - 60000) {
            return $this->cachedToken['token'];
        }

        $res = $this->http->request('POST', $baseUrl.'/v1/oauth2/token', [
            'headers' => [
                'Authorization' => 'Basic '.base64_encode($clientId.':'.$clientSecret),
                'Content-Type' => 'application/x-www-form-urlencoded',
            ],
            'body' => 'grant_type=client_credentials',
            'http_errors' => false,
        ]);

        $status = $res->getStatusCode();
        $decoded = json_decode((string) $res->getBody(), true);
        $body = is_array($decoded) ? $decoded : null;

        if ($status < 200 || $status >= 300) {
            $reason = (is_string($body['error_description'] ?? null) ? $body['error_description'] : null)
                ?? (is_string($body['error'] ?? null) ? $body['error'] : null)
                ?? $res->getReasonPhrase();
            $errName = is_string($body['error'] ?? null) ? $body['error'] : null;

            throw new PayPalApiError($status, "PayPal OAuth token request failed ({$status}): {$reason}", $errName);
        }

        $accessToken = is_string($body['access_token'] ?? null) ? $body['access_token'] : '';
        if ($accessToken === '') {
            throw new PayPalApiError($status, 'PayPal OAuth token response missing access_token');
        }

        $expiresIn = (is_int($body['expires_in'] ?? null) || is_float($body['expires_in'] ?? null)) ? (int) $body['expires_in'] : 300;
        $this->cachedToken = [
            'key' => $cacheKey,
            'token' => $accessToken,
            'expiresAt' => $this->nowMs() + $expiresIn * 1000,
        ];

        return $accessToken;
    }

    /**
     * @param  array{name:string,description?:string,type?:string}  $options
     * @return array{id:string}
     */
    public function createProduct(array $options): array
    {
        $payload = ['name' => $options['name']];
        if (array_key_exists('description', $options)) {
            $payload['description'] = $options['description'];
        }
        $payload['type'] = $options['type'] ?? 'SERVICE';
        $payload['category'] = 'SOFTWARE';
        $product = $this->apiRequest('/v1/catalogs/products', 'POST', $payload);

        return ['id' => (string) ($product['id'] ?? '')];
    }

    /**
     * @param  array{productId:string,name:string,interval:string,price:string,currency?:string,intervalCount?:int}  $options
     * @return array{id:string}
     */
    public function createPlan(array $options): array
    {
        $plan = $this->apiRequest('/v1/billing/plans', 'POST', [
            'product_id' => $options['productId'],
            'name' => $options['name'],
            'billing_cycles' => [
                [
                    'frequency' => [
                        'interval_unit' => $options['interval'],
                        'interval_count' => $options['intervalCount'] ?? 1,
                    ],
                    'tenure_type' => 'REGULAR',
                    'sequence' => 1,
                    'total_cycles' => 0,
                    'pricing_scheme' => [
                        'fixed_price' => [
                            'value' => $options['price'],
                            'currency_code' => $options['currency'] ?? 'USD',
                        ],
                    ],
                ],
            ],
            'payment_preferences' => [
                'auto_bill_outstanding' => true,
                'payment_failure_threshold' => 3,
            ],
        ]);

        return ['id' => (string) ($plan['id'] ?? '')];
    }

    /** @return array<string,mixed> */
    public function getPlan(string $planId): array
    {
        return $this->apiRequest('/v1/billing/plans/'.rawurlencode($planId)) ?? [];
    }

    /**
     * @param  array{planId:string,returnUrl:string,cancelUrl:string,customId?:string,quantity?:int,idempotencyKey?:string}  $options
     * @return array{id:string,url:?string}
     */
    public function createSubscription(array $options): array
    {
        $body = ['plan_id' => $options['planId']];
        if (! empty($options['customId'])) {
            $body['custom_id'] = $options['customId'];
        }
        if (isset($options['quantity']) && $options['quantity'] > 1) {
            $body['quantity'] = (string) $options['quantity'];
        }
        $body['application_context'] = [
            'return_url' => $options['returnUrl'],
            'cancel_url' => $options['cancelUrl'],
            'user_action' => 'SUBSCRIBE_NOW',
        ];
        $headers = ! empty($options['idempotencyKey']) ? ['PayPal-Request-Id' => $options['idempotencyKey']] : [];

        $subscription = $this->apiRequest('/v1/billing/subscriptions', 'POST', $body, $headers) ?? [];

        return [
            'id' => (string) ($subscription['id'] ?? ''),
            'url' => self::approveUrlFromLinks(is_array($subscription['links'] ?? null) ? $subscription['links'] : null),
        ];
    }

    /** @return array<string,mixed> */
    public function getSubscription(string $subscriptionId): array
    {
        return $this->apiRequest('/v1/billing/subscriptions/'.rawurlencode($subscriptionId)) ?? [];
    }

    public function cancelSubscriptionById(string $subscriptionId, ?string $reason = null): bool
    {
        $this->apiRequest(
            '/v1/billing/subscriptions/'.rawurlencode($subscriptionId).'/cancel',
            'POST',
            ['reason' => $reason ?? 'Canceled by the subscriber'],
        );

        return true;
    }

    /** @return array{subscription:array<string,mixed>,approveUrl:?string} */
    public function reviseSubscription(string $subscriptionId, string $planId): array
    {
        $subscription = $this->apiRequest(
            '/v1/billing/subscriptions/'.rawurlencode($subscriptionId).'/revise',
            'POST',
            ['plan_id' => $planId],
        ) ?? [];

        return [
            'subscription' => $subscription,
            'approveUrl' => self::approveUrlFromLinks(is_array($subscription['links'] ?? null) ? $subscription['links'] : null),
        ];
    }

    /**
     * @param  array{amount:string,currency?:string,referenceId?:string,returnUrl:string,cancelUrl:string,customId?:string,idempotencyKey?:string}  $options
     * @return array{id:string,url:?string}
     */
    public function createOrder(array $options): array
    {
        $unit = [];
        if (! empty($options['referenceId'])) {
            $unit['reference_id'] = $options['referenceId'];
        }
        if (! empty($options['customId'])) {
            $unit['custom_id'] = $options['customId'];
        }
        $unit['amount'] = [
            'currency_code' => $options['currency'] ?? 'USD',
            'value' => $options['amount'],
        ];
        $headers = ! empty($options['idempotencyKey']) ? ['PayPal-Request-Id' => $options['idempotencyKey']] : [];

        $order = $this->apiRequest('/v2/checkout/orders', 'POST', [
            'intent' => 'CAPTURE',
            'purchase_units' => [$unit],
            'application_context' => [
                'return_url' => $options['returnUrl'],
                'cancel_url' => $options['cancelUrl'],
                'user_action' => 'PAY_NOW',
            ],
        ], $headers) ?? [];

        return [
            'id' => (string) ($order['id'] ?? ''),
            'url' => self::approveUrlFromLinks(is_array($order['links'] ?? null) ? $order['links'] : null),
        ];
    }

    /** @return array<string,mixed> */
    public function getOrder(string $orderId): array
    {
        return $this->apiRequest('/v2/checkout/orders/'.rawurlencode($orderId)) ?? [];
    }

    /** @return array<string,mixed> */
    public function captureOrder(string $orderId): array
    {
        return $this->apiRequest('/v2/checkout/orders/'.rawurlencode($orderId).'/capture', 'POST') ?? [];
    }

    /**
     * @param  array{authAlgo:string,certUrl:string,transmissionId:string,transmissionSig:string,transmissionTime:string,webhookEvent:array<string,mixed>}  $params
     * @return array{id?:string,type:string,resource:array<string,mixed>}|null
     */
    public function verifyWebhookSignature(array $params): ?array
    {
        $webhookId = $this->env('PAYPAL_WEBHOOK_ID');
        if ($webhookId === '') {
            throw self::configNotConfigured('PAYPAL_WEBHOOK_ID', 'payment webhook verification');
        }

        $result = $this->apiRequest('/v1/notifications/verify-webhook-signature', 'POST', [
            'auth_algo' => $params['authAlgo'],
            'cert_url' => $params['certUrl'],
            'transmission_id' => $params['transmissionId'],
            'transmission_sig' => $params['transmissionSig'],
            'transmission_time' => $params['transmissionTime'],
            'webhook_id' => $webhookId,
            'webhook_event' => $params['webhookEvent'],
        ]) ?? [];

        if (($result['verification_status'] ?? null) !== 'SUCCESS') {
            return null;
        }

        $event = $params['webhookEvent'];
        $out = [
            'type' => is_string($event['event_type'] ?? null) ? $event['event_type'] : '',
            'resource' => is_array($event['resource'] ?? null) ? $event['resource'] : [],
        ];
        if (is_string($event['id'] ?? null)) {
            $out = ['id' => $event['id']] + $out;
        }

        return $out;
    }

    public static function normalizeSubscriptionStatus(?string $rawStatus): string
    {
        return match ($rawStatus) {
            'APPROVAL_PENDING', 'APPROVED' => 'pending',
            'ACTIVE' => 'active',
            'SUSPENDED' => 'past_due',
            'CANCELLED' => 'canceled',
            'EXPIRED' => 'expired',
            default => 'unknown',
        };
    }

    /**
     * @param  array<string,mixed>  $subscription
     * @param  array<string,mixed>|null  $plan
     * @return array<string,mixed>
     */
    public static function normalizeSubscription(array $subscription, ?array $plan = null): array
    {
        $status = is_string($subscription['status'] ?? null) ? $subscription['status'] : null;
        $periodStartRaw = is_string($subscription['status_update_time'] ?? null)
            ? $subscription['status_update_time']
            : (is_string($subscription['create_time'] ?? null) ? $subscription['create_time'] : null);
        $billing = is_array($subscription['billing_info'] ?? null) ? $subscription['billing_info'] : [];
        $periodEndRaw = is_string($billing['next_billing_time'] ?? null) ? $billing['next_billing_time'] : null;

        $result = [
            'provider' => 'paypal',
            'subscriptionId' => (string) ($subscription['id'] ?? ''),
            'productId' => (string) ($plan['product_id'] ?? $subscription['plan_id'] ?? ''),
            'status' => self::normalizeSubscriptionStatus($status),
            'isActive' => $status === 'ACTIVE',
        ];
        $startMs = self::parseIsoMs($periodStartRaw);
        if ($startMs !== null) {
            $result['currentPeriodStart'] = $startMs;
        }
        $endMs = self::parseIsoMs($periodEndRaw);
        if ($endMs !== null) {
            $result['currentPeriodEnd'] = $endMs;
        }
        $result['willRenew'] = $status === 'ACTIVE';
        if ($status === 'CANCELLED' && is_string($subscription['status_update_time'] ?? null)) {
            $canceledMs = self::parseIsoMs($subscription['status_update_time']);
            if ($canceledMs !== null) {
                $result['canceledAt'] = $canceledMs;
            }
        }
        $result['rawData'] = $subscription;

        return $result;
    }

    /** @return array<string,mixed>|null */
    public function verifySubscription(string $subscriptionId): ?array
    {
        try {
            if (str_starts_with($subscriptionId, 'I-')) {
                $subscription = $this->getSubscription($subscriptionId);
                $planId = is_string($subscription['plan_id'] ?? null) ? $subscription['plan_id'] : '';
                $plan = $planId !== '' ? $this->tryGetPlan($planId) : null;
                $normalized = self::normalizeSubscription($subscription, $plan);

                if (! $normalized['isActive']) {
                    return null;
                }

                $periodEnd = $normalized['currentPeriodEnd'] ?? null;
                if (is_int($periodEnd) && $periodEnd <= $this->nowMs()) {
                    return null;
                }

                $result = [
                    'productId' => is_string($plan['product_id'] ?? null) ? $plan['product_id'] : $normalized['productId'],
                    'priceId' => $planId,
                    'transactionId' => $normalized['subscriptionId'],
                ];
                if (is_int($periodEnd)) {
                    $result['expiresAt'] = self::isoFromMs($periodEnd);
                }
                $result['autoRenews'] = $normalized['willRenew'];

                $subscriber = is_array($subscription['subscriber'] ?? null) ? $subscription['subscriber'] : [];
                $data = [];
                if (is_string($subscriber['payer_id'] ?? null)) {
                    $data['customerId'] = $subscriber['payer_id'];
                }
                $data['planId'] = $planId;
                $data['subscriptionId'] = $normalized['subscriptionId'];
                if (is_string($subscription['custom_id'] ?? null) && $subscription['custom_id'] !== '') {
                    $data['userId'] = $subscription['custom_id'];
                }
                $data['viaCheckoutSession'] = true;
                $result['data'] = $data;

                return $result;
            }

            $order = $this->getOrder($subscriptionId);
            if (($order['status'] ?? null) === 'APPROVED') {
                $order = $this->captureOrder($subscriptionId);
            }
            if (($order['status'] ?? null) !== 'COMPLETED') {
                return null;
            }

            $units = is_array($order['purchase_units'] ?? null) ? $order['purchase_units'] : [];
            $unit = is_array($units[0] ?? null) ? $units[0] : [];
            $productId = (is_string($unit['reference_id'] ?? null) ? $unit['reference_id'] : null)
                ?? (is_string($unit['custom_id'] ?? null) ? $unit['custom_id'] : null)
                ?? '';
            $paymentsObj = is_array($unit['payments'] ?? null) ? $unit['payments'] : [];
            $captures = is_array($paymentsObj['captures'] ?? null) ? $paymentsObj['captures'] : [];
            $capture = is_array($captures[0] ?? null) ? $captures[0] : [];

            $payer = is_array($order['payer'] ?? null) ? $order['payer'] : [];
            $data = [];
            if (is_string($payer['payer_id'] ?? null)) {
                $data['customerId'] = $payer['payer_id'];
            }
            $data['orderId'] = (string) ($order['id'] ?? '');
            if (is_string($unit['custom_id'] ?? null) && $unit['custom_id'] !== '') {
                $data['userId'] = $unit['custom_id'];
            }
            $data['viaCheckoutSession'] = true;

            return [
                'productId' => $productId,
                'transactionId' => is_string($capture['id'] ?? null) ? $capture['id'] : (string) ($order['id'] ?? ''),
                'autoRenews' => false,
                'data' => $data,
            ];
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
            /** @var array<string,string|list<string>|null>|null $headers */
            $headers = is_array($request['headers'] ?? null) ? $request['headers'] : null;

            $transmissionId = self::readHeader($headers, 'paypal-transmission-id');
            $transmissionTime = self::readHeader($headers, 'paypal-transmission-time');
            $transmissionSig = self::readHeader($headers, 'paypal-transmission-sig');
            $certUrl = self::readHeader($headers, 'paypal-cert-url');
            $authAlgo = self::readHeader($headers, 'paypal-auth-algo');

            $rawBody = ! empty($request['rawBody']) ? $request['rawBody'] : ($request['body'] ?? null);
            if ($rawBody === null || $rawBody === '' || $transmissionId === null || $transmissionId === '' || $transmissionTime === null || $transmissionTime === '' || $transmissionSig === null || $transmissionSig === '' || $certUrl === null || $certUrl === '') {
                return null;
            }

            if (is_array($rawBody)) {
                /** @var array<string,mixed> $webhookEvent */
                $webhookEvent = $rawBody;
            } elseif (is_string($rawBody)) {
                $decoded = json_decode($rawBody, true, flags: JSON_THROW_ON_ERROR);
                if (! is_array($decoded)) {
                    return null;
                }
                /** @var array<string,mixed> $webhookEvent */
                $webhookEvent = $decoded;
            } else {
                return null;
            }

            $event = $this->verifyWebhookSignature([
                'authAlgo' => $authAlgo ?? '',
                'certUrl' => $certUrl,
                'transmissionId' => $transmissionId,
                'transmissionSig' => $transmissionSig,
                'transmissionTime' => $transmissionTime,
                'webhookEvent' => $webhookEvent,
            ]);

            if ($event === null || $event['type'] === '') {
                return null;
            }

            $resource = $event['resource'];
            if (str_starts_with($event['type'], 'BILLING.SUBSCRIPTION.')) {
                return [
                    'type' => self::mapPayPalEventType($event['type']),
                    'subscription' => $this->subscriptionFieldsFromResource($resource),
                ];
            }

            if (str_starts_with($event['type'], 'PAYMENT.SALE.')) {
                $type = self::mapPayPalEventType($event['type']);
                $billingAgreementId = is_string($resource['billing_agreement_id'] ?? null) ? $resource['billing_agreement_id'] : null;
                if ($billingAgreementId === null || $billingAgreementId === '') {
                    return ['type' => $type];
                }
                try {
                    $subscription = $this->getSubscription($billingAgreementId);

                    return [
                        'type' => $type,
                        'subscription' => $this->subscriptionFieldsFromResource($subscription),
                    ];
                } catch (Throwable) {
                    return ['type' => $type];
                }
            }

            return ['type' => $event['type']];
        } catch (Throwable) {
            return null;
        }
    }

    /**
     * @param  array{userId:string,newProductId:string,previousProductId?:string,quantity?:int}  $params
     * @return array<string,mixed>
     */
    public function updateSubscription(array $params): array
    {
        try {
            $records = $this->bonds?->get('paymentRecords');
            if (is_object($records) && is_callable([$records, 'findByUserId'])) {
                $payment = $records->findByUserId($params['userId'], 'paypal');
                $subscriptionId = is_array($payment['data'] ?? null) && is_string($payment['data']['subscriptionId'] ?? null)
                    ? $payment['data']['subscriptionId']
                    : '';

                if ($subscriptionId !== '') {
                    $revised = $this->reviseSubscription($subscriptionId, $params['newProductId']);
                    if ($revised['approveUrl'] !== null) {
                        return ['updated' => false, 'checkoutUrl' => $revised['approveUrl']];
                    }

                    $sub = $revised['subscription'];
                    $billing = is_array($sub['billing_info'] ?? null) ? $sub['billing_info'] : [];
                    $nextBilling = is_string($billing['next_billing_time'] ?? null) ? self::parseIsoMs($billing['next_billing_time']) : null;
                    $subOut = [];
                    if ($nextBilling !== null && abs((float) $nextBilling) <= self::MAX_DATE_MS) {
                        $subOut['expiresAt'] = self::isoFromMs($nextBilling);
                    }
                    $subOut['autoRenews'] = ($sub['status'] ?? null) === 'ACTIVE';

                    return ['updated' => true, 'subscription' => $subOut];
                }
            }

            $redirects = $this->payments->resolveCheckoutRedirectUrls(['provider' => 'paypal']);
            $timeWindow = intdiv($this->nowMs(), 5 * 60 * 1000);
            $quantity = $params['quantity'] ?? 1;
            $idempotencyKey = substr(hash('sha256', "checkout:{$params['userId']}:{$params['newProductId']}:{$quantity}:{$timeWindow}"), 0, 36);

            $session = $this->createSubscription([
                'planId' => $params['newProductId'],
                'returnUrl' => $redirects['successUrl'],
                'cancelUrl' => $redirects['cancelUrl'],
                'customId' => $params['userId'],
                'quantity' => $quantity,
                'idempotencyKey' => $idempotencyKey,
            ]);

            if ($session['id'] !== '' && $session['url'] !== null && $session['url'] !== '') {
                return ['updated' => false, 'checkoutUrl' => $session['url']];
            }

            return ['updated' => false];
        } catch (Throwable $error) {
            if (Payments::isConfigNotConfiguredError($error)) {
                throw $error;
            }

            return ['updated' => false];
        }
    }

    /** @param array{userId:string} $params */
    public function cancelSubscription(array $params): bool
    {
        try {
            $records = $this->bonds?->get('paymentRecords');
            if (! is_object($records) || ! is_callable([$records, 'findByUserId'])) {
                return false;
            }
            $payment = $records->findByUserId($params['userId'], 'paypal');
            $subscriptionId = is_array($payment['data'] ?? null) && is_string($payment['data']['subscriptionId'] ?? null)
                ? $payment['data']['subscriptionId']
                : '';

            if ($subscriptionId === '') {
                return false;
            }

            return $this->cancelSubscriptionById($subscriptionId);
        } catch (Throwable $error) {
            if (Payments::isConfigNotConfiguredError($error)) {
                throw $error;
            }

            return false;
        }
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @param  array<string,string>  $extraHeaders
     * @return array<string,mixed>|null
     */
    private function apiRequest(string $path, string $method = 'GET', ?array $body = null, array $extraHeaders = []): ?array
    {
        $token = $this->getAccessToken();
        $headers = ['Authorization' => 'Bearer '.$token];
        if ($body !== null) {
            $headers['Content-Type'] = 'application/json';
        }
        $headers = array_merge($headers, $extraHeaders);

        $options = [
            'headers' => $headers,
            'http_errors' => false,
        ];
        if ($body !== null) {
            $options['body'] = json_encode($body, JSON_THROW_ON_ERROR);
        }

        $res = $this->http->request($method, $this->getBaseUrl().$path, $options);
        $status = $res->getStatusCode();
        if ($status === 204) {
            return null;
        }

        $decoded = json_decode((string) $res->getBody(), true);
        $parsed = is_array($decoded) ? $decoded : null;

        if ($status < 200 || $status >= 300) {
            $reason = (is_string($parsed['message'] ?? null) ? $parsed['message'] : null)
                ?? (is_string($parsed['error_description'] ?? null) ? $parsed['error_description'] : null)
                ?? $res->getReasonPhrase();
            $errName = (is_string($parsed['name'] ?? null) ? $parsed['name'] : null)
                ?? (is_string($parsed['error'] ?? null) ? $parsed['error'] : null);
            $debugId = is_string($parsed['debug_id'] ?? null) ? $parsed['debug_id'] : null;

            throw new PayPalApiError($status, "PayPal {$method} {$path} failed ({$status}): {$reason}", $errName, $debugId);
        }

        /** @var array<string,mixed>|null $parsed */
        return $parsed;
    }

    /** @return array<string,mixed>|null */
    private function tryGetPlan(string $planId): ?array
    {
        try {
            return $this->getPlan($planId);
        } catch (Throwable) {
            return null;
        }
    }

    /**
     * @param  array<string,mixed>  $subscription
     * @return array<string,mixed>
     */
    private function subscriptionFieldsFromResource(array $subscription): array
    {
        $planId = is_string($subscription['plan_id'] ?? null) ? $subscription['plan_id'] : null;
        $plan = ($planId !== null && $planId !== '') ? $this->tryGetPlan($planId) : null;
        $billing = is_array($subscription['billing_info'] ?? null) ? $subscription['billing_info'] : [];
        $payer = is_array($subscription['subscriber'] ?? null) ? $subscription['subscriber'] : [];
        $nextBillingMs = is_string($billing['next_billing_time'] ?? null) ? self::parseIsoMs($billing['next_billing_time']) : null;
        $rawStatus = is_string($subscription['status'] ?? null) ? $subscription['status'] : null;

        $fields = [];
        if (is_string($payer['payer_id'] ?? null)) {
            $fields['customerId'] = $payer['payer_id'];
        }
        if (is_string($subscription['id'] ?? null)) {
            $fields['transactionId'] = $subscription['id'];
        }
        if (is_string($plan['product_id'] ?? null)) {
            $fields['productId'] = $plan['product_id'];
        }
        if ($planId !== null && $planId !== '') {
            $fields['priceId'] = $planId;
        }
        if ($nextBillingMs !== null) {
            $fields['expiresAt'] = self::isoFromMs($nextBillingMs);
        }
        $fields['autoRenews'] = $rawStatus === 'ACTIVE';
        $fields['status'] = self::normalizeSubscriptionStatus($rawStatus);
        $fields['isActive'] = $rawStatus === 'ACTIVE';

        return $fields;
    }

    private static function mapPayPalEventType(string $eventType): string
    {
        return match ($eventType) {
            'BILLING.SUBSCRIPTION.CREATED', 'BILLING.SUBSCRIPTION.ACTIVATED' => 'created',
            'BILLING.SUBSCRIPTION.UPDATED', 'BILLING.SUBSCRIPTION.RE-ACTIVATED', 'PAYMENT.SALE.COMPLETED' => 'renewed',
            'BILLING.SUBSCRIPTION.CANCELLED' => 'canceled',
            'BILLING.SUBSCRIPTION.SUSPENDED' => 'paused',
            'BILLING.SUBSCRIPTION.EXPIRED' => 'expired',
            'PAYMENT.SALE.REFUNDED', 'PAYMENT.SALE.REVERSED' => 'refund',
            default => $eventType,
        };
    }

    /** @param array<array-key,mixed>|null $links */
    private static function approveUrlFromLinks(?array $links): ?string
    {
        if ($links === null) {
            return null;
        }
        foreach ($links as $link) {
            if (is_array($link) && ($link['rel'] ?? null) === 'approve' && is_string($link['href'] ?? null)) {
                return $link['href'];
            }
        }

        return null;
    }

    /** @param array<string,string|list<string>|null>|null $headers */
    private static function readHeader(?array $headers, string $name): ?string
    {
        if ($headers === null) {
            return null;
        }
        if (array_key_exists($name, $headers)) {
            $val = $headers[$name];

            return is_array($val) ? ($val[0] ?? null) : $val;
        }
        foreach ($headers as $key => $val) {
            if (strtolower($key) === $name) {
                return is_array($val) ? ($val[0] ?? null) : $val;
            }
        }

        return null;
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

        return new ConfigurationError(implode(' ', array_filter([
            $key.' is not set — '.$capability.' is disabled.',
            $meta['description'] ?? null,
            $meta !== null ? 'Get it at '.$meta['helpUrl'].' and add it to api/.env.' : null,
        ])));
    }
}
