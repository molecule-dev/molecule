<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final class FcmPush
{
    public readonly string $platform;

    private ?string $access = null;

    private float $expiresAt = 0;

    private string $project = '';

    private string $email = '';

    private string $key = '';

    private string $tokenUri = '';

    private string $endpoint = '';

    /** @param array<string,string> $config */
    public function __construct(#[\SensitiveParameter] array $config = [], private readonly ClientInterface $http = new Client)
    {
        $this->platform = 'fcm';
        if ($config) {
            $this->configure($config);
        }
    }

    /** @param array<string,string>|null $config */
    public function configure(#[\SensitiveParameter] ?array $config = null): void
    {
        $raw = $config['serviceAccountJson'] ?? getenv('FCM_SERVICE_ACCOUNT_JSON');
        $account = $raw ? json_decode($raw, true, flags: JSON_THROW_ON_ERROR) : [];
        $this->project = $config['projectId'] ?? $account['project_id'] ?? (getenv('FCM_PROJECT_ID') ?: '');
        $this->email = $config['clientEmail'] ?? $account['client_email'] ?? (getenv('FCM_CLIENT_EMAIL') ?: '');
        $this->key = str_replace('\\n', "\n", $config['privateKey'] ?? $account['private_key'] ?? (getenv('FCM_PRIVATE_KEY') ?: ''));
        $this->tokenUri = $config['tokenUri'] ?? $account['token_uri'] ?? 'https://oauth2.googleapis.com/token';
        $this->endpoint = rtrim($config['endpointBaseUrl'] ?? 'https://fcm.googleapis.com', '/');
        $this->clearTokenCache();
    }

    public function clearTokenCache(): void
    {
        $this->access = null;
        $this->expiresAt = 0;
    }

    private static function encode(string $s): string
    {
        return rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
    }

    public function buildServiceAccountJwt(?int $now = null): string
    {
        $now ??= time();
        $claims = ['iss' => $this->email, 'sub' => $this->email, 'scope' => 'https://www.googleapis.com/auth/firebase.messaging', 'aud' => $this->tokenUri, 'iat' => $now, 'exp' => $now + 3600];
        $body = self::encode('{"alg":"RS256","typ":"JWT"}').'.'.self::encode(json_encode($claims, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES));
        if (! openssl_sign($body, $signature, $this->key, OPENSSL_ALGO_SHA256)) {
            throw new RuntimeException('FCM signing failed');
        }

        return $body.'.'.self::encode($signature);
    }

    private function access(): string
    {
        if ($this->access !== null && microtime(true) < $this->expiresAt - 60) {
            return $this->access;
        }
        if (! $this->project || ! $this->key || ! $this->email) {
            $this->configure();
        }
        if (! $this->project || ! $this->key || ! $this->email) {
            throw new RuntimeException('FCM push notifications not configured. Set FCM_SERVICE_ACCOUNT_JSON or FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY.');
        }
        $response = $this->http->request('POST', $this->tokenUri, ['http_errors' => false, 'allow_redirects' => false, 'timeout' => 30, 'form_params' => ['grant_type' => 'urn:ietf:params:oauth:grant-type:jwt-bearer', 'assertion' => $this->buildServiceAccountJwt()]]);
        $body = (string) $response->getBody();
        $code = $response->getStatusCode();
        if ($code < 200 || $code >= 300) {
            throw new FcmPushError("FCM OAuth2 token exchange failed ($code): $body", $code, $body);
        }
        $data = json_decode($body, true, flags: JSON_THROW_ON_ERROR);
        if (empty($data['access_token'])) {
            throw new FcmPushError('FCM OAuth2 token response missing access_token.', $code, $body);
        }
        $this->expiresAt = microtime(true) + (is_int($data['expires_in'] ?? null) || is_float($data['expires_in'] ?? null) ? $data['expires_in'] : 3600);

        return $this->access = $data['access_token'];
    }

    /** @param array<string,mixed> $payload
     * @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public static function buildFcmMessage(string $token, array $payload, ?array $options = null, ?int $now = null): array
    {
        $message = compact('token');
        $opts = $payload['options'] ?? [];
        $silent = $opts['silent'] ?? false;
        if (! $silent) {
            $message['notification'] = ['title' => $payload['title']] + array_intersect_key($opts, ['body' => true, 'image' => true]);
        }
        foreach ($opts['data'] ?? [] as $key => $v) {
            $message['data'][$key] = is_string($v) ? $v : json_encode($v, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        }
        if (isset($options['urgency'])) {
            $message['android']['priority'] = $options['urgency'] === 'high' ? 'high' : 'normal';
        }
        if ($silent) {
            $headers = ['apns-push-type' => 'background', 'apns-priority' => '5'];
        } elseif (isset($options['urgency'])) {
            $headers = ['apns-priority' => $options['urgency'] === 'high' ? '10' : '5'];
        }
        if (isset($options['ttl'])) {
            $ttl = max(0, (int) floor($options['ttl']));
            $message['android']['ttl'] = $ttl.'s';
            $headers['apns-expiration'] = (string) (($now ?? time()) + $ttl);
        }
        if (isset($options['topic'])) {
            $message['android']['collapse_key'] = $options['topic'];
            $headers['apns-collapse-id'] = $options['topic'];
        }
        foreach (['tag', 'icon'] as $key) {
            if (isset($opts[$key])) {
                $message['android']['notification'][$key] = $opts[$key];
            }
        }
        if (isset($headers)) {
            $message['apns']['headers'] = $headers;
        }
        if ($silent) {
            $message['apns']['payload']['aps']['content-available'] = 1;
        }
        if (isset($opts['badge']) && preg_match('/^\d+$/D', (string) $opts['badge'])) {
            $message['apns']['payload']['aps']['badge'] = (int) $opts['badge'];
        }

        return compact('message');
    }

    /** @param array<string,mixed> $payload
     * @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function send(string $token, array $payload, ?array $options = null): array
    {
        $auth = $this->access();
        $url = $this->endpoint.'/v1/projects/'.rawurlencode($this->project).'/messages:send';
        $response = $this->http->request('POST', $url, ['timeout' => 30, 'http_errors' => false, 'allow_redirects' => false, 'headers' => ['Authorization' => 'Bearer '.$auth], 'json' => self::buildFcmMessage($token, $payload, $options)]);
        $body = (string) $response->getBody();
        $statusCode = $response->getStatusCode();
        $headers = [];
        foreach ($response->getHeaders() as $key => $values) {
            $headers[strtolower($key)] = implode(', ', $values);
        }
        if ($statusCode >= 200 && $statusCode < 300) {
            return compact('statusCode', 'headers', 'body');
        }
        if ($statusCode === 401) {
            $this->clearTokenCache();
        }
        $error = json_decode($body, true)['error'] ?? [];
        $code = null;
        foreach ($error['details'] ?? [] as $detail) {
            if (is_string($detail['errorCode'] ?? null)) {
                $code = $detail['errorCode'];
                break;
            }
        }
        $gone = $code === 'UNREGISTERED' || ($error['status'] ?? null) === 'NOT_FOUND' || in_array($statusCode, [404, 410], true);
        $message = ! empty($error['message']) ? 'FCM send failed ('.($code ?? $statusCode).'): '.$error['message'] : "FCM send failed with status $statusCode";
        throw new FcmPushError($message, $gone ? 410 : $statusCode, $body, $code ?? $error['status'] ?? null);
    }

    /** @param list<string> $tokens
     * @param array<string,mixed> $payload
     * @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function sendMany(array $tokens, array $payload, ?array $options = null): array
    {
        $rows = [];
        foreach ($tokens as $token) {
            try {
                $result = $this->send($token, $payload, $options);
                $rows[] = compact('token', 'result');
            } catch (Throwable $error) {
                $rows[] = compact('token', 'error');
            }
        }

        return $rows;
    }
}
