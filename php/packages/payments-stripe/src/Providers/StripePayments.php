<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use JsonException;
use Molecule\Bonds;
use Molecule\Core\ConfigurationError;
use Molecule\Core\Payments;
use RuntimeException;
use Throwable;

final readonly class StripePayments
{
    public const string DEFAULT_API_BASE_URL = 'https://api.stripe.com';

    public const int DEFAULT_TIMEOUT_MS = 15000;

    public const int DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

    private const float MAX_DATE_MS = 8.64e15;

    /** @var array<string,array{description:string,helpUrl:string}> */
    private const array SECRET_META = [
        'STRIPE_SECRET_KEY' => [
            'description' => 'Stripe secret key — Stripe Dashboard → Developers → API keys; use the sk_test_ key in test mode, sk_live_ in production.',
            'helpUrl' => 'https://dashboard.stripe.com/apikeys',
        ],
        'STRIPE_WEBHOOK_SECRET' => [
            'description' => 'Stripe webhook signing secret — Stripe Dashboard → Developers → Webhooks → Add endpoint pointing at {apiUrl}/api/users/payment-notification/stripe, then copy its signing secret.',
            'helpUrl' => 'https://dashboard.stripe.com/webhooks',
        ],
    ];

    public string $providerName;

    public string $verifyFlow;

    public string $notificationFlow;

    private ClientInterface $http;

    private Payments $payments;

    private string $apiBaseUrl;

    /**
     * @param  array<string,string>|null  $environment
     * @param  (Closure(): int)|null  $clock
     */
    public function __construct(
        ?ClientInterface $http = null,
        private ?Bonds $bonds = null,
        ?Payments $payments = null,
        private ?array $environment = null,
        private ?Closure $clock = null,
        ?string $apiBaseUrl = null,
    ) {
        $this->providerName = 'stripe';
        $this->verifyFlow = 'subscription';
        $this->notificationFlow = 'webhook';
        $this->http = $http ?? new Client;
        $this->payments = $payments ?? new Payments($environment);
        $this->apiBaseUrl = rtrim($apiBaseUrl ?? self::DEFAULT_API_BASE_URL, '/');
    }

    /**
     * @param  array{priceId:string,quantity?:int|float,successUrl:string,cancelUrl:string,customerId?:string,clientReferenceId?:string,metadata?:array<string,string>,idempotencyKey?:string}  $options
     * @return array{id:string,url:?string}
     */
    public function createCheckoutSession(array $options): array
    {
        $qty = max(1, (int) floor($options['quantity'] ?? 1));
        $params = [
            'mode' => 'subscription',
            'payment_method_types' => ['card'],
            'line_items' => [
                [
                    'price' => $options['priceId'],
                    'quantity' => $qty,
                ],
            ],
            'success_url' => $options['successUrl'],
            'cancel_url' => $options['cancelUrl'],
        ];
        if (! empty($options['customerId'])) {
            $params['customer'] = $options['customerId'];
        }
        if (! empty($options['clientReferenceId'])) {
            $params['client_reference_id'] = $options['clientReferenceId'];
        }
        if (isset($options['metadata'])) {
            $params['metadata'] = $options['metadata'];
            $params['subscription_data'] = ['metadata' => $options['metadata']];
        }

        $session = $this->stripeRequest('POST', '/v1/checkout/sessions', $params, $options['idempotencyKey'] ?? null);

        return [
            'id' => (string) ($session['id'] ?? ''),
            'url' => is_string($session['url'] ?? null) ? $session['url'] : null,
        ];
    }

    /**
     * @param  array{customerId:string,returnUrl?:string}  $options
     * @return array{id:string,url:string}|null
     */
    public function createPortalSessionForCustomer(array $options): ?array
    {
        try {
            $returnUrl = $options['returnUrl'] ?? ($this->env('APP_ORIGIN') ?: ($this->env('ORIGIN') ?: null));
            $params = ['customer' => $options['customerId']];
            if ($returnUrl !== null) {
                $params['return_url'] = $returnUrl;
            }
            $session = $this->stripeRequest('POST', '/v1/billing_portal/sessions', $params);

            return [
                'id' => (string) ($session['id'] ?? ''),
                'url' => (string) ($session['url'] ?? ''),
            ];
        } catch (Throwable) {
            return null;
        }
    }

    /** @return array{id:string,url:?string,subscription?:string} */
    public function getCheckoutSession(string $sessionId): array
    {
        $session = $this->stripeRequest('GET', '/v1/checkout/sessions/'.rawurlencode($sessionId));
        $sub = $session['subscription'] ?? null;
        $subId = is_string($sub) ? $sub : (is_array($sub) && is_string($sub['id'] ?? null) ? $sub['id'] : null);

        $out = [
            'id' => (string) ($session['id'] ?? ''),
            'url' => is_string($session['url'] ?? null) ? $session['url'] : null,
        ];
        if ($subId !== null) {
            $out['subscription'] = $subId;
        }

        return $out;
    }

    /** @return array<string,mixed> */
    public function getSubscription(string $subscriptionId): array
    {
        $sub = $this->stripeRequest('GET', '/v1/subscriptions/'.rawurlencode($subscriptionId), ['expand' => ['items.data']]);

        return self::toSubscriptionResult($sub);
    }

    /** @return array<string,mixed> */
    public function cancelSubscriptionImmediately(string $subscriptionId): array
    {
        $sub = $this->stripeRequest('DELETE', '/v1/subscriptions/'.rawurlencode($subscriptionId));

        return self::toSubscriptionResult($sub);
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array<string,mixed>
     */
    public function updateSubscriptionDirect(string $subscriptionId, array $params): array
    {
        $sub = $this->stripeRequest('POST', '/v1/subscriptions/'.rawurlencode($subscriptionId), $params);

        return self::toSubscriptionResult($sub);
    }

    /** @return array{type:string,data:array{object:array<string,mixed>}} */
    public function verifyWebhookSignature(
        string $payload,
        string $signature,
        ?string $secretOverride = null,
        int $toleranceSeconds = self::DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    ): array {
        $webhookSecret = ($secretOverride !== null && $secretOverride !== '') ? $secretOverride : $this->env('STRIPE_WEBHOOK_SECRET');
        if ($webhookSecret === '') {
            throw self::configNotConfigured('STRIPE_WEBHOOK_SECRET', 'payment webhook verification');
        }

        $timestamp = null;
        $signatures = [];
        foreach (explode(',', $signature) as $pair) {
            $eq = strpos($pair, '=');
            if ($eq === false) {
                continue;
            }
            $k = trim(substr($pair, 0, $eq));
            $v = trim(substr($pair, $eq + 1));
            if ($k === 't' && preg_match('/^\d+$/D', $v) === 1) {
                $timestamp = (int) $v;
            } elseif ($k === 'v1' && $v !== '') {
                $signatures[] = $v;
            }
        }

        if ($timestamp === null || $signatures === []) {
            throw new RuntimeException('Unable to extract timestamp and signatures from header');
        }

        $expected = hash_hmac('sha256', $timestamp.'.'.$payload, $webhookSecret);
        $matched = false;
        foreach ($signatures as $candidate) {
            if (hash_equals($expected, $candidate)) {
                $matched = true;
                break;
            }
        }
        if (! $matched) {
            throw new RuntimeException('No signatures found matching the expected signature for payload.');
        }

        $nowSec = intdiv($this->nowMs(), 1000);
        if ($toleranceSeconds > 0 && abs($nowSec - $timestamp) > $toleranceSeconds) {
            throw new RuntimeException('Timestamp outside the tolerance zone');
        }

        try {
            $event = json_decode($payload, true, flags: JSON_THROW_ON_ERROR);
        } catch (JsonException $e) {
            throw new RuntimeException('Invalid webhook JSON payload', 0, $e);
        }

        if (! is_array($event)) {
            throw new RuntimeException('Invalid webhook event object');
        }

        $data = is_array($event['data'] ?? null) ? $event['data'] : [];
        $obj = $data['object'] ?? null;

        /** @var array<string,mixed> $object */
        $object = is_array($obj) && ($obj === [] || ! array_is_list($obj)) ? $obj : [];

        return [
            'type' => is_string($event['type'] ?? null) ? $event['type'] : '',
            'data' => ['object' => $object],
        ];
    }

    /**
     * @param  array{customerId?:string,metadata?:array<string,string>,idempotencyKey?:string}  $params
     * @return array{id:string,clientSecret:string,customerId:string}
     */
    public function createSetupIntent(array $params): array
    {
        $customerId = $params['customerId'] ?? null;
        if ($customerId === null || $customerId === '') {
            $custParams = isset($params['metadata']) ? ['metadata' => $params['metadata']] : [];
            $custIdem = ! empty($params['idempotencyKey']) ? $params['idempotencyKey'].':customer' : null;
            $customer = $this->stripeRequest('POST', '/v1/customers', $custParams, $custIdem);
            $customerId = (string) ($customer['id'] ?? '');
        }

        $intentParams = [
            'customer' => $customerId,
            'payment_method_types' => ['card'],
            'usage' => 'off_session',
        ];
        if (isset($params['metadata'])) {
            $intentParams['metadata'] = $params['metadata'];
        }
        $setupIntent = $this->stripeRequest('POST', '/v1/setup_intents', $intentParams, $params['idempotencyKey'] ?? null);

        $clientSecret = is_string($setupIntent['client_secret'] ?? null) ? $setupIntent['client_secret'] : '';
        if ($clientSecret === '') {
            throw new RuntimeException('Stripe SetupIntent missing client_secret');
        }

        return [
            'id' => (string) ($setupIntent['id'] ?? ''),
            'clientSecret' => $clientSecret,
            'customerId' => $customerId,
        ];
    }

    /** @return array{id:string,customerId?:string,brand:string,last4:string,expMonth:int,expYear:int}|null */
    public function retrievePaymentMethod(string $paymentMethodId): ?array
    {
        try {
            $pm = $this->stripeRequest('GET', '/v1/payment_methods/'.rawurlencode($paymentMethodId));
            $card = is_array($pm['card'] ?? null) ? $pm['card'] : null;
            if ($card === null) {
                return null;
            }
            $out = ['id' => (string) ($pm['id'] ?? '')];
            $cust = $pm['customer'] ?? null;
            if (is_string($cust) && $cust !== '') {
                $out['customerId'] = $cust;
            } elseif (is_array($cust) && is_string($cust['id'] ?? null) && $cust['id'] !== '') {
                $out['customerId'] = $cust['id'];
            }
            $out['brand'] = (string) ($card['brand'] ?? '');
            $out['last4'] = (string) ($card['last4'] ?? '');
            $out['expMonth'] = (int) ($card['exp_month'] ?? 0);
            $out['expYear'] = (int) ($card['exp_year'] ?? 0);

            return $out;
        } catch (Throwable) {
            return null;
        }
    }

    /** @return array{id:string,customerId?:string,brand:string,last4:string,expMonth:int,expYear:int}|null */
    public function getPaymentMethod(string $providerPaymentMethodId): ?array
    {
        return $this->retrievePaymentMethod($providerPaymentMethodId);
    }

    public function detachPaymentMethod(string $paymentMethodId): bool
    {
        try {
            $this->stripeRequest('POST', '/v1/payment_methods/'.rawurlencode($paymentMethodId).'/detach');

            return true;
        } catch (Throwable) {
            return false;
        }
    }

    /**
     * @param  array{customerId:string,amountCents:int|float,currency?:string,priceId:string,subscriptionId?:string,description?:string,metadata?:array<string,string>,idempotencyKey:string}  $options
     * @return array{id:string,amountCents:int}
     */
    public function reportUsageOverage(array $options): array
    {
        $metadata = ($options['metadata'] ?? []) + ['overagePriceId' => $options['priceId']];
        $params = [
            'customer' => $options['customerId'],
            'amount' => (int) round($options['amountCents']),
            'currency' => $options['currency'] ?? 'usd',
            'metadata' => $metadata,
        ];
        if (isset($options['description'])) {
            $params['description'] = $options['description'];
        }
        if (! empty($options['subscriptionId'])) {
            $params['subscription'] = $options['subscriptionId'];
        }

        $item = $this->stripeRequest('POST', '/v1/invoiceitems', $params, $options['idempotencyKey']);

        return [
            'id' => (string) ($item['id'] ?? ''),
            'amountCents' => (int) ($item['amount'] ?? 0),
        ];
    }

    /**
     * @param  array{customerId:string,amountCents:int|float,currency?:string,paymentMethodId?:string,description?:string,metadata?:array<string,string>,idempotencyKey:string}  $options
     * @return array{id:?string,status:string,amountCents:int,declineCode?:string,failureMessage?:string}
     */
    public function chargeOffSession(array $options): array
    {
        $amount = (int) round($options['amountCents']);
        if (! is_finite((float) $options['amountCents']) || $amount <= 0) {
            throw new RuntimeException('chargeOffSession requires a positive amountCents');
        }

        $paymentMethodId = $options['paymentMethodId'] ?? null;
        if ($paymentMethodId === null || $paymentMethodId === '') {
            try {
                $customer = $this->stripeRequest('GET', '/v1/customers/'.rawurlencode($options['customerId']));
                if (empty($customer['deleted'])) {
                    $invSettings = is_array($customer['invoice_settings'] ?? null) ? $customer['invoice_settings'] : [];
                    $defaultPm = $invSettings['default_payment_method'] ?? null;
                    $paymentMethodId = is_string($defaultPm) ? $defaultPm : (is_array($defaultPm) && is_string($defaultPm['id'] ?? null) ? $defaultPm['id'] : null);
                }
            } catch (Throwable) {
                // Fall back to listing cards
            }
        }

        if ($paymentMethodId === null || $paymentMethodId === '') {
            $methods = $this->stripeRequest('GET', '/v1/payment_methods', [
                'customer' => $options['customerId'],
                'type' => 'card',
                'limit' => 1,
            ]);
            $data = is_array($methods['data'] ?? null) ? $methods['data'] : [];
            $first = is_array($data[0] ?? null) ? $data[0] : [];
            $paymentMethodId = is_string($first['id'] ?? null) ? $first['id'] : null;
        }

        if ($paymentMethodId === null || $paymentMethodId === '') {
            return [
                'id' => null,
                'status' => 'failed',
                'amountCents' => 0,
                'failureMessage' => 'No saved card on file for this customer.',
            ];
        }

        try {
            $params = [
                'customer' => $options['customerId'],
                'amount' => $amount,
                'currency' => $options['currency'] ?? 'usd',
                'payment_method' => $paymentMethodId,
                'off_session' => true,
                'confirm' => true,
                'automatic_payment_methods' => ['enabled' => true, 'allow_redirects' => 'never'],
            ];
            if (isset($options['description'])) {
                $params['description'] = $options['description'];
            }
            if (isset($options['metadata'])) {
                $params['metadata'] = $options['metadata'];
            }

            $intent = $this->stripeRequest('POST', '/v1/payment_intents', $params, $options['idempotencyKey']);
            if (($intent['status'] ?? null) === 'succeeded') {
                $received = is_int($intent['amount_received'] ?? null) && $intent['amount_received'] > 0
                    ? $intent['amount_received']
                    : $amount;

                return [
                    'id' => (string) ($intent['id'] ?? ''),
                    'status' => 'succeeded',
                    'amountCents' => $received,
                ];
            }

            $lastErr = is_array($intent['last_payment_error'] ?? null) ? $intent['last_payment_error'] : [];
            $out = [
                'id' => (string) ($intent['id'] ?? ''),
                'status' => ($intent['status'] ?? null) === 'requires_action' ? 'requires_action' : 'failed',
                'amountCents' => 0,
            ];
            if (is_string($lastErr['message'] ?? null)) {
                $out['failureMessage'] = $lastErr['message'];
            }
            if (is_string($lastErr['decline_code'] ?? null) && $lastErr['decline_code'] !== '') {
                $out['declineCode'] = $lastErr['decline_code'];
            }

            return $out;
        } catch (StripeApiError $error) {
            if ($error->stripeType === 'card_error') {
                $intent = $error->paymentIntent;
                $out = [
                    'id' => is_string($intent['id'] ?? null) ? $intent['id'] : null,
                    'status' => ($intent['status'] ?? null) === 'requires_action' ? 'requires_action' : 'failed',
                    'amountCents' => 0,
                ];
                if ($error->declineCode !== null && $error->declineCode !== '') {
                    $out['declineCode'] = $error->declineCode;
                }
                $out['failureMessage'] = $error->getMessage();

                return $out;
            }

            throw $error;
        }
    }

    public static function normalizeSubscriptionStatus(?string $rawStatus): string
    {
        return match ($rawStatus) {
            'active' => 'active',
            'canceled' => 'canceled',
            'incomplete' => 'pending',
            'incomplete_expired' => 'expired',
            'past_due', 'unpaid' => 'past_due',
            'paused' => 'paused',
            'trialing' => 'trialing',
            default => 'unknown',
        };
    }

    /**
     * @param  array<string,mixed>  $subscription
     * @return array<string,mixed>
     */
    public static function normalizeSubscription(array $subscription): array
    {
        $items = is_array($subscription['items'] ?? null) ? $subscription['items'] : [];
        $data = is_array($items['data'] ?? null) ? $items['data'] : [];
        $first = is_array($data[0] ?? null) ? $data[0] : [];
        $price = is_array($first['price'] ?? null) ? $first['price'] : [];
        $status = is_string($subscription['status'] ?? null) ? $subscription['status'] : null;

        $result = [
            'provider' => 'stripe',
            'subscriptionId' => (string) ($subscription['id'] ?? ''),
            'productId' => is_string($price['product'] ?? null) ? $price['product'] : '',
            'status' => self::normalizeSubscriptionStatus($status),
            'isActive' => $status === 'active' || $status === 'trialing',
            'currentPeriodStart' => (int) ($subscription['current_period_start'] ?? 0) * 1000,
            'currentPeriodEnd' => (int) ($subscription['current_period_end'] ?? 0) * 1000,
            'willRenew' => empty($subscription['cancel_at_period_end']),
        ];
        if (! empty($subscription['canceled_at']) && (is_int($subscription['canceled_at']) || is_float($subscription['canceled_at']))) {
            $result['canceledAt'] = (int) $subscription['canceled_at'] * 1000;
        }
        $result['rawData'] = $subscription;

        return $result;
    }

    // ─── Stripe Connect ────────────────────────────────────────────────────

    /**
     * @param  array{type:string,country:string,email:string,businessProfile?:array<string,string>,metadata?:array<string,string>,idempotencyKey?:string}  $params
     * @return array{id:string}
     */
    public function createConnectedAccount(array $params): array
    {
        $body = [
            'type' => $params['type'],
            'country' => $params['country'],
            'email' => $params['email'],
        ];
        if (isset($params['businessProfile'])) {
            $bp = [];
            $map = [
                'name' => 'name',
                'url' => 'url',
                'productDescription' => 'product_description',
                'supportEmail' => 'support_email',
                'supportPhone' => 'support_phone',
                'mcc' => 'mcc',
            ];
            foreach ($map as $from => $to) {
                if (isset($params['businessProfile'][$from])) {
                    $bp[$to] = $params['businessProfile'][$from];
                }
            }
            $body['business_profile'] = $bp;
        }
        if (isset($params['metadata'])) {
            $body['metadata'] = $params['metadata'];
        }

        $account = $this->stripeRequest('POST', '/v1/accounts', $body, $params['idempotencyKey'] ?? null);

        return ['id' => (string) ($account['id'] ?? '')];
    }

    /**
     * @param  array{accountId:string,returnUrl:string,refreshUrl:string,type:string,idempotencyKey?:string}  $params
     * @return array{url:string,expiresAt:int}
     */
    public function createAccountLink(array $params): array
    {
        $link = $this->stripeRequest('POST', '/v1/account_links', [
            'account' => $params['accountId'],
            'return_url' => $params['returnUrl'],
            'refresh_url' => $params['refreshUrl'],
            'type' => $params['type'],
        ], $params['idempotencyKey'] ?? null);

        return [
            'url' => (string) ($link['url'] ?? ''),
            'expiresAt' => (int) ($link['expires_at'] ?? 0),
        ];
    }

    /**
     * @param  array{amount:int,currency:string,destination:string,sourceTransaction?:string,transferGroup?:string,metadata?:array<string,string>,idempotencyKey?:string}  $params
     * @return array{id:string,amount:int,currency:string,destination:string,transferGroup?:string}
     */
    public function createTransfer(array $params): array
    {
        $body = [
            'amount' => $params['amount'],
            'currency' => $params['currency'],
            'destination' => $params['destination'],
        ];
        if (isset($params['sourceTransaction'])) {
            $body['source_transaction'] = $params['sourceTransaction'];
        }
        if (isset($params['transferGroup'])) {
            $body['transfer_group'] = $params['transferGroup'];
        }
        if (isset($params['metadata'])) {
            $body['metadata'] = $params['metadata'];
        }

        $transfer = $this->stripeRequest('POST', '/v1/transfers', $body, $params['idempotencyKey'] ?? null);
        $dest = $transfer['destination'] ?? null;
        $out = [
            'id' => (string) ($transfer['id'] ?? ''),
            'amount' => (int) ($transfer['amount'] ?? 0),
            'currency' => (string) ($transfer['currency'] ?? ''),
            'destination' => is_string($dest) ? $dest : (is_array($dest) && is_string($dest['id'] ?? null) ? $dest['id'] : ''),
        ];
        if (is_string($transfer['transfer_group'] ?? null)) {
            $out['transferGroup'] = $transfer['transfer_group'];
        }

        return $out;
    }

    /**
     * @param  array{accountId:string,amount:int,currency:string,method?:string,metadata?:array<string,string>,idempotencyKey?:string}  $params
     * @return array{id:string,amount:int,currency:string,status:string,arrivalDate:int}
     */
    public function createPayout(array $params): array
    {
        $body = [
            'amount' => $params['amount'],
            'currency' => $params['currency'],
        ];
        if (isset($params['method'])) {
            $body['method'] = $params['method'];
        }
        if (isset($params['metadata'])) {
            $body['metadata'] = $params['metadata'];
        }

        $payout = $this->stripeRequest('POST', '/v1/payouts', $body, $params['idempotencyKey'] ?? null, $params['accountId']);

        return [
            'id' => (string) ($payout['id'] ?? ''),
            'amount' => (int) ($payout['amount'] ?? 0),
            'currency' => (string) ($payout['currency'] ?? ''),
            'status' => (string) ($payout['status'] ?? ''),
            'arrivalDate' => (int) ($payout['arrival_date'] ?? 0),
        ];
    }

    /** @return array{id:string,chargesEnabled:bool,payoutsEnabled:bool,requirementsCurrent:bool,type?:string,currentlyDue:list<string>} */
    public function getAccountStatus(string $accountId): array
    {
        $account = $this->stripeRequest('GET', '/v1/accounts/'.rawurlencode($accountId));
        $reqs = is_array($account['requirements'] ?? null) ? $account['requirements'] : [];
        $currentlyDueRaw = is_array($reqs['currently_due'] ?? null) ? $reqs['currently_due'] : [];
        $currentlyDue = array_values(array_map(static fn (mixed $v): string => (string) $v, $currentlyDueRaw));

        $out = [
            'id' => (string) ($account['id'] ?? ''),
            'chargesEnabled' => ($account['charges_enabled'] ?? null) === true,
            'payoutsEnabled' => ($account['payouts_enabled'] ?? null) === true,
            'requirementsCurrent' => $currentlyDue === [],
        ];
        if (is_string($account['type'] ?? null)) {
            $out['type'] = $account['type'];
        }
        $out['currentlyDue'] = $currentlyDue;

        return $out;
    }

    /**
     * @param  array<string,string|list<string>|null>  $headers
     * @return array{type:string,rawType:string,resourceId?:string,accountId?:string,data:array<string,mixed>}
     */
    public function processConnectWebhook(array $headers, string $body): array
    {
        $signature = self::readHeader($headers, 'stripe-signature');
        if ($signature === null || $signature === '') {
            throw new RuntimeException('Missing stripe-signature header');
        }

        $connectSecret = $this->env('STRIPE_CONNECT_WEBHOOK_SECRET');
        $verified = $this->verifyWebhookSignature($body, $signature, $connectSecret !== '' ? $connectSecret : null);
        $rawType = $verified['type'];
        $data = $verified['data']['object'];
        $accountHeader = self::readHeader($headers, 'stripe-account');

        $type = in_array($rawType, ['account.updated', 'payout.created', 'transfer.created', 'application_fee.refunded'], true)
            ? $rawType
            : 'unknown';

        $out = [
            'type' => $type,
            'rawType' => $rawType,
        ];
        if (is_string($data['id'] ?? null)) {
            $out['resourceId'] = $data['id'];
        }
        $accountId = ($accountHeader !== null && $accountHeader !== '')
            ? $accountHeader
            : (is_string($data['account'] ?? null) ? $data['account'] : null);
        if ($accountId !== null) {
            $out['accountId'] = $accountId;
        }
        $out['data'] = $data;

        return $out;
    }

    // ─── PaymentProvider Bond Adapter Methods ──────────────────────────────

    /** @return array<string,mixed>|null */
    public function verifySubscription(string $subscriptionId): ?array
    {
        try {
            $viaCheckoutSession = str_starts_with($subscriptionId, 'cs_');
            $resolvedSubscriptionId = $subscriptionId;
            if ($viaCheckoutSession) {
                $session = $this->getCheckoutSession($subscriptionId);
                if (empty($session['subscription'])) {
                    return null;
                }
                $resolvedSubscriptionId = $session['subscription'];
            }

            $subscription = $this->getSubscription($resolvedSubscriptionId);
            $normalized = self::normalizeSubscription($subscription);

            if (! $normalized['isActive']) {
                return null;
            }

            $periodEnd = $normalized['currentPeriodEnd'];
            if (is_int($periodEnd) && $periodEnd > 0 && $periodEnd <= $this->nowMs()) {
                return null;
            }

            $items = is_array($subscription['items'] ?? null) ? $subscription['items'] : [];
            $dataArr = is_array($items['data'] ?? null) ? $items['data'] : [];
            $first = is_array($dataArr[0] ?? null) ? $dataArr[0] : [];
            $price = is_array($first['price'] ?? null) ? $first['price'] : [];
            $verifiedPriceId = isset($price['id']) && is_scalar($price['id']) ? (string) $price['id'] : null;

            $result = ['productId' => $normalized['productId']];
            if ($verifiedPriceId !== null && $verifiedPriceId !== '') {
                $result['priceId'] = $verifiedPriceId;
            }
            $result['transactionId'] = $normalized['subscriptionId'];
            if (is_int($periodEnd) && $periodEnd > 0) {
                $result['expiresAt'] = self::isoFromMs($periodEnd);
            }
            $result['autoRenews'] = $normalized['willRenew'];

            $data = [];
            if (is_string($subscription['customer'] ?? null)) {
                $data['customerId'] = $subscription['customer'];
            }
            $data['viaCheckoutSession'] = $viaCheckoutSession;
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
            $rawBody = ! empty($request['rawBody']) ? $request['rawBody'] : ($request['body'] ?? null);
            /** @var array<string,string|list<string>|null>|null $headers */
            $headers = is_array($request['headers'] ?? null) ? $request['headers'] : null;
            $signature = self::readHeader($headers, 'stripe-signature');

            if (! is_string($rawBody) || $rawBody === '' || $signature === null || $signature === '') {
                return null;
            }

            $event = $this->verifyWebhookSignature($rawBody, $signature);
            if (! str_starts_with($event['type'], 'customer.subscription.')) {
                return ['type' => $event['type']];
            }

            $subData = $event['data']['object'];
            $items = is_array($subData['items'] ?? null) ? $subData['items'] : [];
            $dataArr = is_array($items['data'] ?? null) ? $items['data'] : [];
            $subItem = is_array($dataArr[0] ?? null) ? $dataArr[0] : [];
            $price = is_array($subItem['price'] ?? null) ? $subItem['price'] : [];

            $productId = isset($price['product']) && is_scalar($price['product']) && (string) $price['product'] !== ''
                ? (string) $price['product']
                : null;
            $priceId = isset($price['id']) && is_scalar($price['id']) && (string) $price['id'] !== ''
                ? (string) $price['id']
                : null;

            $periodEnd = $subItem['current_period_end'] ?? $subData['current_period_end'] ?? null;
            $expiresAt = (is_int($periodEnd) || is_float($periodEnd)) && $periodEnd != 0 && abs((float) $periodEnd * 1000) <= self::MAX_DATE_MS
                ? self::isoFromMs((int) ($periodEnd * 1000))
                : null;

            $autoRenews = $event['type'] !== 'customer.subscription.deleted'
                && empty($subData['canceled_at'])
                && empty($subData['cancel_at_period_end']);

            $rawStatus = is_string($subData['status'] ?? null) ? $subData['status'] : null;
            $status = self::normalizeSubscriptionStatus($rawStatus);
            $isActive = $rawStatus === 'active' || $rawStatus === 'trialing';

            $subOut = [];
            if (isset($subData['customer']) && is_scalar($subData['customer']) && (string) $subData['customer'] !== '') {
                $subOut['customerId'] = (string) $subData['customer'];
            }
            if ($productId !== null) {
                $subOut['productId'] = $productId;
            }
            if ($priceId !== null) {
                $subOut['priceId'] = $priceId;
            }
            if ($expiresAt !== null) {
                $subOut['expiresAt'] = $expiresAt;
            }
            $subOut['autoRenews'] = $autoRenews;
            $subOut['status'] = $status;
            $subOut['isActive'] = $isActive;

            return [
                'type' => self::mapStripeEventType($event['type']),
                'subscription' => $subOut,
            ];
        } catch (Throwable) {
            return null;
        }
    }

    /**
     * @param  array{userId:string,newProductId:string,previousProductId?:string,quantity?:int|float}  $params
     * @return array<string,mixed>
     */
    public function updateSubscription(array $params): array
    {
        try {
            $records = $this->bonds?->get('paymentRecords');
            if (is_object($records) && is_callable([$records, 'findByUserId'])) {
                $payment = $records->findByUserId($params['userId'], 'stripe');
                $subscriptionId = is_array($payment['data'] ?? null) && is_string($payment['data']['subscriptionId'] ?? null)
                    ? $payment['data']['subscriptionId']
                    : '';

                if ($subscriptionId !== '') {
                    $subscription = $this->getSubscription($subscriptionId);
                    $status = is_string($subscription['status'] ?? null) && $subscription['status'] !== '' ? $subscription['status'] : null;
                    if ($status !== null && ! in_array($status, ['active', 'trialing', 'canceled', 'incomplete_expired'], true)) {
                        return ['updated' => false];
                    }

                    $items = is_array($subscription['items'] ?? null) ? $subscription['items'] : [];
                    $dataArr = is_array($items['data'] ?? null) ? $items['data'] : [];
                    $firstItemId = is_array($dataArr[0] ?? null) && is_string($dataArr[0]['id'] ?? null) ? $dataArr[0]['id'] : '';

                    if ($firstItemId !== '' && ($status === 'active' || $status === 'trialing' || $status === null)) {
                        $updated = $this->updateSubscriptionDirect($subscriptionId, [
                            'proration_behavior' => 'always_invoice',
                            'payment_behavior' => 'error_if_incomplete',
                            'items' => [
                                [
                                    'id' => $firstItemId,
                                    'price' => $params['newProductId'],
                                    'quantity' => max(1, (int) floor($params['quantity'] ?? 1)),
                                ],
                            ],
                        ]);

                        $updItems = is_array($updated['items'] ?? null) ? $updated['items'] : [];
                        $updData = is_array($updItems['data'] ?? null) ? $updItems['data'] : [];
                        $updItem = is_array($updData[0] ?? null) ? $updData[0] : [];
                        $itemPeriodEnd = $updItem['current_period_end'] ?? null;
                        $periodEnd = (is_int($itemPeriodEnd) || is_float($itemPeriodEnd))
                            ? (int) $itemPeriodEnd
                            : (int) ($updated['current_period_end'] ?? 0);

                        $subOut = [];
                        if ($periodEnd > 0) {
                            $subOut['expiresAt'] = self::isoFromMs($periodEnd * 1000);
                        }
                        $subOut['autoRenews'] = empty($updated['cancel_at_period_end']);

                        return ['updated' => true, 'subscription' => $subOut];
                    }
                }
            }

            $redirects = $this->payments->resolveCheckoutRedirectUrls([
                'provider' => 'stripe',
                'sessionIdToken' => '{CHECKOUT_SESSION_ID}',
            ]);

            $timeWindow = intdiv($this->nowMs(), 5 * 60 * 1000);
            $qtyRaw = $params['quantity'] ?? 1;
            $idempotencyKey = hash('sha256', "checkout:{$params['userId']}:{$params['newProductId']}:{$qtyRaw}:{$timeWindow}");

            $checkoutOpts = [
                'priceId' => $params['newProductId'],
                'successUrl' => $redirects['successUrl'],
                'cancelUrl' => $redirects['cancelUrl'],
                'clientReferenceId' => $params['userId'],
                'metadata' => ['userId' => $params['userId']],
                'idempotencyKey' => $idempotencyKey,
            ];
            if (isset($params['quantity'])) {
                $checkoutOpts['quantity'] = $params['quantity'];
            }
            $session = $this->createCheckoutSession($checkoutOpts);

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
            $payment = $records->findByUserId($params['userId'], 'stripe');
            $subscriptionId = is_array($payment['data'] ?? null) && is_string($payment['data']['subscriptionId'] ?? null)
                ? $payment['data']['subscriptionId']
                : '';

            if ($subscriptionId === '') {
                return false;
            }

            $subscription = $this->getSubscription($subscriptionId);
            if ($subscription === []) {
                return false;
            }

            $updated = $this->updateSubscriptionDirect($subscriptionId, ['cancel_at_period_end' => true]);

            return $updated !== [];
        } catch (Throwable $error) {
            if (Payments::isConfigNotConfiguredError($error)) {
                throw $error;
            }

            return false;
        }
    }

    /**
     * @param  array{userId:string,returnUrl?:string}  $params
     * @return array{id:string,url:string}|null
     */
    public function createPortalSession(array $params): ?array
    {
        try {
            $records = $this->bonds?->get('paymentRecords');
            if (! is_object($records) || ! is_callable([$records, 'findByUserId'])) {
                return null;
            }
            $payment = $records->findByUserId($params['userId'], 'stripe');
            $customerId = is_array($payment['data'] ?? null) && is_string($payment['data']['customerId'] ?? null)
                ? $payment['data']['customerId']
                : '';

            if ($customerId === '') {
                return null;
            }

            $portalOpts = ['customerId' => $customerId];
            if (isset($params['returnUrl'])) {
                $portalOpts['returnUrl'] = $params['returnUrl'];
            }

            return $this->createPortalSessionForCustomer($portalOpts);
        } catch (Throwable $error) {
            if (Payments::isConfigNotConfiguredError($error)) {
                throw $error;
            }

            return null;
        }
    }

    // ─── Internal Helpers ──────────────────────────────────────────────────

    /**
     * @param  array<string,mixed>  $params
     * @return array<string,mixed>
     */
    private function stripeRequest(
        string $method,
        string $path,
        array $params = [],
        ?string $idempotencyKey = null,
        ?string $stripeAccount = null,
    ): array {
        $key = $this->env('STRIPE_SECRET_KEY');
        if ($key === '') {
            throw self::configNotConfigured('STRIPE_SECRET_KEY', 'payments');
        }

        $headers = [
            'Authorization' => 'Bearer '.$key,
            'Accept' => 'application/json',
        ];
        if ($idempotencyKey !== null && $idempotencyKey !== '') {
            $headers['Idempotency-Key'] = $idempotencyKey;
        }
        if ($stripeAccount !== null && $stripeAccount !== '') {
            $headers['Stripe-Account'] = $stripeAccount;
        }

        $flat = self::flattenFormParams($params);
        $url = $this->apiBaseUrl.$path;
        $options = [
            'headers' => $headers,
            'http_errors' => false,
            'timeout' => self::DEFAULT_TIMEOUT_MS / 1000,
        ];

        if ($method === 'GET' || $method === 'DELETE') {
            if ($flat !== []) {
                $url .= '?'.self::encodeForm($flat);
            }
        } else {
            $options['headers']['Content-Type'] = 'application/x-www-form-urlencoded';
            if ($flat !== []) {
                $options['body'] = self::encodeForm($flat);
            }
        }

        $res = $this->http->request($method, $url, $options);
        $status = $res->getStatusCode();
        $decoded = json_decode((string) $res->getBody(), true);
        $body = is_array($decoded) ? $decoded : [];

        if ($status < 200 || $status >= 300) {
            $err = is_array($body['error'] ?? null) ? $body['error'] : [];
            $msg = is_string($err['message'] ?? null) ? $err['message'] : "Stripe request failed ({$status})";
            $type = is_string($err['type'] ?? null) ? $err['type'] : null;
            $code = is_string($err['code'] ?? null) ? $err['code'] : null;
            $decline = is_string($err['decline_code'] ?? null) ? $err['decline_code'] : null;
            /** @var array<string,mixed>|null $pi */
            $pi = is_array($err['payment_intent'] ?? null) ? $err['payment_intent'] : null;

            throw new StripeApiError($msg, $status, $type, $code, $decline, $pi);
        }

        /** @var array<string,mixed> $body */
        return $body;
    }

    /**
     * @param  array<string,mixed>  $sub
     * @return array<string,mixed>
     */
    private static function toSubscriptionResult(array $sub): array
    {
        $items = is_array($sub['items'] ?? null) ? $sub['items'] : [];
        $rawData = is_array($items['data'] ?? null) ? $items['data'] : [];
        $mappedItems = [];
        foreach ($rawData as $item) {
            if (! is_array($item)) {
                continue;
            }
            $row = ['id' => (string) ($item['id'] ?? '')];
            if (isset($item['quantity'])) {
                $row['quantity'] = $item['quantity'];
            }
            if (is_array($item['price'] ?? null)) {
                $priceObj = ['id' => (string) ($item['price']['id'] ?? '')];
                if (is_string($item['price']['product'] ?? null)) {
                    $priceObj['product'] = $item['price']['product'];
                }
                $row['price'] = $priceObj;
            }
            $mappedItems[] = $row;
        }

        $firstRaw = is_array($rawData[0] ?? null) ? $rawData[0] : [];
        $customer = $sub['customer'] ?? null;
        $customerId = is_string($customer) ? $customer : (is_array($customer) && is_string($customer['id'] ?? null) ? $customer['id'] : null);

        $out = [
            'id' => (string) ($sub['id'] ?? ''),
            'status' => (string) ($sub['status'] ?? ''),
        ];
        if ($customerId !== null) {
            $out['customer'] = $customerId;
        }
        $out['items'] = ['data' => $mappedItems];
        $out['current_period_start'] = (int) ($firstRaw['current_period_start'] ?? 0);
        $out['current_period_end'] = (int) ($firstRaw['current_period_end'] ?? 0);
        $out['cancel_at_period_end'] = (bool) ($sub['cancel_at_period_end'] ?? false);
        $out['canceled_at'] = isset($sub['canceled_at']) && is_int($sub['canceled_at']) ? $sub['canceled_at'] : null;

        return $out;
    }

    private static function mapStripeEventType(string $eventType): string
    {
        return match ($eventType) {
            'customer.subscription.created' => 'created',
            'customer.subscription.updated', 'customer.subscription.resumed', 'customer.subscription.pending_update_applied' => 'renewed',
            'customer.subscription.deleted' => 'canceled',
            'customer.subscription.paused' => 'paused',
            'customer.subscription.pending_update_expired' => 'expired',
            'customer.subscription.trial_will_end' => 'trial_ending',
            default => $eventType,
        };
    }

    /**
     * @param  array<array-key,mixed>  $params
     * @return list<array{0:string,1:string}>
     */
    private static function flattenFormParams(array $params, string $prefix = ''): array
    {
        $pairs = [];
        foreach ($params as $key => $value) {
            if ($value === null) {
                continue;
            }
            $fullKey = $prefix === '' ? (string) $key : $prefix.'['.$key.']';
            if (is_array($value)) {
                array_push($pairs, ...self::flattenFormParams($value, $fullKey));
            } elseif (is_bool($value)) {
                $pairs[] = [$fullKey, $value ? 'true' : 'false'];
            } elseif (is_scalar($value)) {
                $pairs[] = [$fullKey, (string) $value];
            }
        }

        return $pairs;
    }

    /** @param list<array{0:string,1:string}> $pairs */
    private static function encodeForm(array $pairs): string
    {
        $parts = [];
        foreach ($pairs as [$k, $v]) {
            $encodedKey = str_replace(['%5B', '%5D'], ['[', ']'], rawurlencode($k));
            $parts[] = $encodedKey.'='.rawurlencode($v);
        }

        return implode('&', $parts);
    }

    /** @param array<string,string|list<string>|null>|null $headers */
    private static function readHeader(?array $headers, string $lowerName): ?string
    {
        if ($headers === null) {
            return null;
        }
        if (array_key_exists($lowerName, $headers)) {
            $val = $headers[$lowerName];

            return is_array($val) ? ($val[0] ?? null) : $val;
        }
        foreach ($headers as $key => $val) {
            if (strtolower($key) === $lowerName) {
                return is_array($val) ? ($val[0] ?? null) : $val;
            }
        }

        return null;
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
