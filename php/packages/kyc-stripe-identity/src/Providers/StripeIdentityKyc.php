<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Exception\GuzzleException;
use GuzzleHttp\Exception\RequestException;
use JsonException;
use Molecule\Core\ConfigurationError;
use RuntimeException;

final readonly class StripeIdentityKyc
{
    public const string DEFAULT_API_BASE_URL = 'https://api.stripe.com';

    public const string DEFAULT_API_VERSION = '2024-06-20';

    public const int DEFAULT_TIMEOUT_MS = 15000;

    public const int DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

    /** @var array<string,array{description:string,helpUrl:string}> */
    private const array SECRET_META = [
        'STRIPE_SECRET_KEY' => [
            'description' => 'Stripe secret key — Stripe Dashboard → Developers → API keys; use the sk_test_ key in test mode, sk_live_ in production.',
            'helpUrl' => 'https://dashboard.stripe.com/apikeys',
        ],
        'STRIPE_IDENTITY_WEBHOOK_SECRET' => [
            'description' => 'Stripe Identity webhook signing secret — Add a webhook endpoint for Identity events in the Stripe Dashboard and copy its signing secret.',
            'helpUrl' => 'https://dashboard.stripe.com/webhooks',
        ],
    ];

    private string $apiBaseUrl;

    private string $apiVersion;

    private int $timeoutMs;

    private int $webhookToleranceSeconds;

    private ClientInterface $http;

    /**
     * @param  array{secretKey?:?string,webhookSecret?:?string,apiBaseUrl?:?string,timeoutMs?:?int,apiVersion?:?string,webhookToleranceSeconds?:?int}  $options
     * @param  (Closure(): int)|null  $clock
     * @param  array<string,string>|null  $environment
     */
    public function __construct(
        private array $options = [],
        ?ClientInterface $http = null,
        private ?Closure $clock = null,
        private ?array $environment = null,
    ) {
        $this->apiBaseUrl = $options['apiBaseUrl'] ?? self::DEFAULT_API_BASE_URL;
        $this->apiVersion = $options['apiVersion'] ?? self::DEFAULT_API_VERSION;
        $this->timeoutMs = $options['timeoutMs'] ?? self::DEFAULT_TIMEOUT_MS;
        $this->webhookToleranceSeconds = $options['webhookToleranceSeconds'] ?? self::DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
        $this->http = $http ?? new Client;
    }

    /**
     * @param  array{userId:string,type:string,returnUrl?:string,metadata?:array<string,string>}  $options
     * @return array{sessionId:string,url:?string,expiresAt?:int}
     */
    public function createVerificationSession(array $options): array
    {
        $body = $this->buildCreateBody($options);
        $raw = $this->stripeFetch('POST', '/v1/identity/verification_sessions', 'createSession', $body);

        return $this->toSession($raw);
    }

    /**
     * @return array{sessionId:string,status:string,type?:string,lastErrorCode?:string,lastErrorReason?:string}
     */
    public function getVerificationStatus(string $sessionId): array
    {
        $raw = $this->stripeFetch('GET', '/v1/identity/verification_sessions/'.rawurlencode($sessionId), 'getStatus');

        return $this->toStatus($raw);
    }

    /**
     * @return array{sessionId:string,status:string,type?:string,lastErrorCode?:string,lastErrorReason?:string}
     */
    public function cancelVerificationSession(string $sessionId): array
    {
        $raw = $this->stripeFetch('POST', '/v1/identity/verification_sessions/'.rawurlencode($sessionId).'/cancel', 'cancelSession');

        return $this->toStatus($raw);
    }

    /**
     * @param  array<string,string|list<string>|null>  $headers
     * @return array{type:string,sessionId:string,userId?:string,verificationType?:string,metadata?:array<string,string>,lastErrorCode?:string,lastErrorReason?:string,raw:array<string,mixed>}
     */
    public function processWebhook(array $headers, string $rawBody): array
    {
        $signature = self::headerValue($headers, 'stripe-signature');
        self::verifyStripeSignature($rawBody, $signature, $this->getWebhookSecret(), $this->webhookToleranceSeconds, $this->nowMs());

        try {
            $event = json_decode($rawBody, true, flags: JSON_THROW_ON_ERROR);
        } catch (JsonException $e) {
            throw new RuntimeException('Stripe Identity webhook payload is not valid JSON', 0, $e);
        }

        if (! is_array($event)) {
            throw new RuntimeException('Stripe Identity webhook event type not supported: ');
        }

        $rawType = is_string($event['type'] ?? null) ? $event['type'] : '';
        $normalizedType = self::mapWebhookEventType($rawType);
        if ($normalizedType === null) {
            throw new RuntimeException('Stripe Identity webhook event type not supported: '.$rawType);
        }

        $data = is_array($event['data'] ?? null) ? $event['data'] : [];
        $session = is_array($data['object'] ?? null) ? $data['object'] : [];
        $sessionId = is_string($session['id'] ?? null) ? $session['id'] : '';
        if ($sessionId === '') {
            throw new RuntimeException('Stripe Identity webhook payload missing session id');
        }

        $result = [
            'type' => $normalizedType,
            'sessionId' => $sessionId,
        ];

        $metadata = is_array($session['metadata'] ?? null) ? $session['metadata'] : null;
        if ($metadata !== null) {
            /** @var array<string,string> $stringMeta */
            $stringMeta = [];
            foreach ($metadata as $k => $v) {
                $stringMeta[(string) $k] = (string) $v;
            }
            if (isset($stringMeta['molecule_user_id'])) {
                $result['userId'] = $stringMeta['molecule_user_id'];
            }
            $mappedType = self::mapType(is_string($session['type'] ?? null) ? $session['type'] : null);
            if ($mappedType !== null) {
                $result['verificationType'] = $mappedType;
            }
            $result['metadata'] = $stringMeta;
        } else {
            $mappedType = self::mapType(is_string($session['type'] ?? null) ? $session['type'] : null);
            if ($mappedType !== null) {
                $result['verificationType'] = $mappedType;
            }
        }

        $lastError = is_array($session['last_error'] ?? null) ? $session['last_error'] : null;
        if (is_string($lastError['code'] ?? null)) {
            $result['lastErrorCode'] = $lastError['code'];
        }
        if (is_string($lastError['reason'] ?? null)) {
            $result['lastErrorReason'] = $lastError['reason'];
        }

        /** @var array<string,mixed> $rawEvent */
        $rawEvent = $event;
        $result['raw'] = $rawEvent;

        return $result;
    }

    public static function verifyStripeSignature(
        string $payload,
        ?string $signatureHeader,
        string $secret,
        int $toleranceSeconds = self::DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
        ?int $nowMs = null,
    ): void {
        if ($signatureHeader === null || $signatureHeader === '') {
            throw new RuntimeException('Stripe Identity webhook signature missing');
        }

        $parsed = self::parseSignatureHeader($signatureHeader);
        if ($parsed === null) {
            throw new RuntimeException('Stripe Identity webhook signature malformed');
        }

        $nowSeconds = intdiv($nowMs ?? (int) floor(microtime(true) * 1000), 1000);
        if (abs($nowSeconds - $parsed['timestamp']) > $toleranceSeconds) {
            throw new RuntimeException('Stripe Identity webhook signature expired');
        }

        $expected = hash_hmac('sha256', $parsed['timestamp'].'.'.$payload, $secret);
        foreach ($parsed['signatures'] as $candidate) {
            if (hash_equals($expected, $candidate)) {
                return;
            }
        }

        throw new RuntimeException('Stripe Identity webhook signature mismatch');
    }

    /** @return array{timestamp:int,signatures:list<string>}|null */
    private static function parseSignatureHeader(string $raw): ?array
    {
        $timestamp = null;
        $signatures = [];
        foreach (explode(',', $raw) as $pair) {
            $eq = strpos($pair, '=');
            if ($eq === false) {
                continue;
            }
            $key = trim(substr($pair, 0, $eq));
            $value = trim(substr($pair, $eq + 1));
            if ($key === '' || $value === '') {
                continue;
            }
            if ($key === 't') {
                if (preg_match('/^\d+$/D', $value) === 1) {
                    $parsed = (int) $value;
                    if ((string) $parsed === ltrim($value, '0') || ($value === '0' && $parsed === 0)) {
                        $timestamp = $parsed;
                    }
                }
            } elseif ($key === 'v1') {
                $signatures[] = strtolower($value);
            }
        }

        if ($timestamp === null || $signatures === []) {
            return null;
        }

        return ['timestamp' => $timestamp, 'signatures' => $signatures];
    }

    /** @param array<string,string|list<string>|null> $headers */
    private static function headerValue(array $headers, string $name): ?string
    {
        $target = strtolower($name);
        foreach ($headers as $key => $value) {
            if (strtolower($key) !== $target) {
                continue;
            }
            if (is_array($value)) {
                return $value[0] ?? null;
            }
            if (is_string($value)) {
                return $value;
            }
        }

        return null;
    }

    private static function mapStatus(?string $raw): string
    {
        return match ($raw) {
            'verified' => 'verified',
            'canceled' => 'canceled',
            'processing' => 'processing',
            'requires_input', 'requires_action' => 'requires_input',
            default => 'pending',
        };
    }

    private static function mapType(?string $raw): ?string
    {
        return match ($raw) {
            'document', 'id_number', 'address' => $raw,
            default => null,
        };
    }

    private static function mapWebhookEventType(?string $raw): ?string
    {
        return match ($raw) {
            'identity.verification_session.verified' => 'verification.verified',
            'identity.verification_session.requires_input' => 'verification.requires_input',
            'identity.verification_session.canceled' => 'verification.canceled',
            default => null,
        };
    }

    /** @param array{userId:string,type:string,returnUrl?:string,metadata?:array<string,string>} $options */
    private function buildCreateBody(array $options): string
    {
        $body = [
            'type' => $options['type'],
            'metadata[molecule_user_id]' => $options['userId'],
            'metadata[molecule_verification_type]' => $options['type'],
        ];
        if (! empty($options['returnUrl'])) {
            $body['return_url'] = $options['returnUrl'];
        }
        if (isset($options['metadata'])) {
            foreach ($options['metadata'] as $key => $value) {
                $body['metadata['.$key.']'] = $value;
            }
        }

        return http_build_query($body, '', '&', PHP_QUERY_RFC1738);
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return array{sessionId:string,url:?string,expiresAt?:int}
     */
    private function toSession(array $raw): array
    {
        $sessionId = is_string($raw['id'] ?? null) ? $raw['id'] : '';
        if ($sessionId === '') {
            throw new RuntimeException('Stripe Identity createSession failed: missing id in response');
        }

        $result = [
            'sessionId' => $sessionId,
            'url' => is_string($raw['url'] ?? null) ? $raw['url'] : null,
        ];
        $expiresAt = $raw['expires_at'] ?? null;
        if ((is_int($expiresAt) || is_float($expiresAt)) && $expiresAt > 0) {
            $result['expiresAt'] = (int) ($expiresAt * 1000);
        }

        return $result;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return array{sessionId:string,status:string,type?:string,lastErrorCode?:string,lastErrorReason?:string}
     */
    private function toStatus(array $raw): array
    {
        $sessionId = is_string($raw['id'] ?? null) ? $raw['id'] : '';
        if ($sessionId === '') {
            throw new RuntimeException('Stripe Identity getStatus failed: missing id in response');
        }

        $result = [
            'sessionId' => $sessionId,
            'status' => self::mapStatus(is_string($raw['status'] ?? null) ? $raw['status'] : null),
        ];
        $type = self::mapType(is_string($raw['type'] ?? null) ? $raw['type'] : null);
        if ($type !== null) {
            $result['type'] = $type;
        }
        $lastError = is_array($raw['last_error'] ?? null) ? $raw['last_error'] : null;
        if (is_string($lastError['code'] ?? null)) {
            $result['lastErrorCode'] = $lastError['code'];
        }
        if (is_string($lastError['reason'] ?? null)) {
            $result['lastErrorReason'] = $lastError['reason'];
        }

        return $result;
    }

    /** @return array<string,mixed> */
    private function stripeFetch(string $method, string $path, string $scope, ?string $body = null): array
    {
        $secretKey = $this->getSecretKey();
        $headers = [
            'authorization' => 'Bearer '.$secretKey,
            'accept' => 'application/json',
            'stripe-version' => $this->apiVersion,
        ];
        if ($method === 'POST') {
            $headers['content-type'] = 'application/x-www-form-urlencoded';
        }

        $requestOptions = [
            'headers' => $headers,
            'http_errors' => false,
            'timeout' => $this->timeoutMs / 1000,
        ];
        if ($body !== null) {
            $requestOptions['body'] = $body;
        }

        try {
            $response = $this->http->request($method, $this->apiBaseUrl.$path, $requestOptions);
            $status = $response->getStatusCode();
            $rawText = (string) $response->getBody();

            if ($status < 200 || $status >= 300) {
                $code = null;
                $decoded = json_decode($rawText, true);
                if (is_array($decoded) && is_array($decoded['error'] ?? null) && is_string($decoded['error']['code'] ?? null)) {
                    $code = $decoded['error']['code'];
                }

                throw self::sanitizeError($scope, $status, $code);
            }

            $parsed = json_decode($rawText, true, flags: JSON_THROW_ON_ERROR);
            if (! is_array($parsed)) {
                throw self::sanitizeError($scope);
            }

            /** @var array<string,mixed> $parsed */
            return $parsed;
        } catch (ConnectException $e) {
            $msg = strtolower($e->getMessage());
            if (str_contains($msg, 'timed out') || str_contains($msg, 'timeout')) {
                throw self::sanitizeError($scope, null, 'timeout');
            }

            throw self::sanitizeError($scope);
        } catch (RequestException|GuzzleException|JsonException) {
            throw self::sanitizeError($scope);
        } catch (RuntimeException $e) {
            if (str_starts_with($e->getMessage(), 'Stripe Identity ')) {
                throw $e;
            }

            throw self::sanitizeError($scope);
        }
    }

    private static function sanitizeError(string $scope, ?int $status = null, ?string $code = null): RuntimeException
    {
        $parts = ['Stripe Identity '.$scope.' failed'];
        if ($status !== null) {
            $parts[] = 'status='.$status;
        }
        if ($code !== null && $code !== '') {
            $parts[] = 'code='.$code;
        }

        return new RuntimeException(implode(' ', $parts));
    }

    private function getSecretKey(): string
    {
        $key = $this->options['secretKey'] ?? $this->env('STRIPE_SECRET_KEY');
        if ($key === '') {
            throw self::configNotConfigured('STRIPE_SECRET_KEY', 'identity verification');
        }

        return $key;
    }

    private function getWebhookSecret(): string
    {
        $secret = $this->options['webhookSecret'] ?? $this->env('STRIPE_IDENTITY_WEBHOOK_SECRET');
        if ($secret === '') {
            throw self::configNotConfigured('STRIPE_IDENTITY_WEBHOOK_SECRET', 'identity verification webhooks');
        }

        return $secret;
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
