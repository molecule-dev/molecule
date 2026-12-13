<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\ConnectTimeoutException;
use GuzzleHttp\Exception\NetworkTimeoutException;
use GuzzleHttp\Exception\ResponseTimeoutException;
use Psr\Http\Message\ResponseInterface;
use RuntimeException;
use Throwable;

final readonly class GenericOAuth
{
    public function __construct(private ClientInterface $http, private float $timeout = 10000, private string $userAgent = 'molecule-oauth-client/1.0', private string $clientAuthMethod = 'body', private ?\Closure $nowMs = null)
    {
        if (! is_finite($timeout) || $timeout <= 0) {
            throw new RuntimeException('OAuth timeout must be positive and finite');
        }
        if (! in_array($clientAuthMethod, ['body', 'header'], true)) {
            throw new RuntimeException('OAuth client authentication must use body or header');
        }
    }

    private static function validate(string $url): void
    {
        $p = parse_url($url);
        if (! $p || ! isset($p['scheme']) || preg_match('/[\x00-\x20\\\\]/', $url)) {
            throw new RuntimeException('The configured OAuth URL is invalid.');
        }
        if (! in_array($p['scheme'], ['http', 'https'], true) || isset($p['user']) || isset($p['pass'])) {
            throw new RuntimeException('The configured OAuth URL must use HTTP or HTTPS without user info.');
        }
        if (! isset($p['host'])) {
            throw new RuntimeException('The configured OAuth URL is invalid.');
        }
    }

    /** @param array<string,mixed> $config
     * @param array<string,mixed>|null $options */
    public function getAuthorizationUrl(array $config, ?array $options = null): string
    {
        $url = $config['authorizationUrl'];
        self::validate($url);
        $parts = explode('#', $url, 2);
        [$base,$query] = array_pad(explode('?', $parts[0], 2), 2, '');
        $params = [];
        foreach (explode('&', $query) as $pair) {
            if ($pair === '') {
                continue;
            }
            [$key,$value] = array_pad(explode('=', $pair, 2), 2, '');
            $params[urldecode($key)] = urldecode($value);
        }
        $params['client_id'] = $config['clientId'];
        $params['redirect_uri'] = $config['redirectUri'];
        $params['response_type'] = 'code';
        if (! empty($config['scopes'])) {
            $params['scope'] = implode($config['scopeDelimiter'] ?? ' ', $config['scopes']);
        }
        if (! empty($options['state'])) {
            $params['state'] = $options['state'];
        }
        if (! empty($options['codeChallenge'])) {
            $params['code_challenge'] = $options['codeChallenge'];
            $params['code_challenge_method'] = $options['codeChallengeMethod'] ?? 'S256';
        }
        $params = array_replace($params, $options['additionalParams'] ?? []);

        return $base.'?'.str_replace('%2A', '*', http_build_query($params, '', '&')).(isset($parts[1]) ? '#'.$parts[1] : '');
    }

    /** @param array<string,string> $headers */
    private function send(string $operation, string $url, string $method, #[\SensitiveParameter] array $headers, #[\SensitiveParameter] ?string $body): ResponseInterface
    {
        self::validate($url);
        try {
            $response = $this->http->request($method, $url, ['headers' => $headers, 'body' => $body, 'http_errors' => false, 'allow_redirects' => false, 'timeout' => ceil($this->timeout) / 1000]);
        } catch (Throwable $e) {
            $type = $e instanceof NetworkTimeoutException || $e instanceof ConnectTimeoutException || $e instanceof ResponseTimeoutException || (is_callable([$e, 'getHandlerContext']) && ($e->getHandlerContext()['errno'] ?? null) === 28) ? 'TimeoutError' : 'TypeError';
            throw new RuntimeException("OAuth $operation failed ($type).");
        }
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("OAuth $operation failed ($status).");
        }

        return $response;
    }

    /** @param array<string,mixed> $config
     * @param array<string,string> $params
     * @param array<string,mixed>|null $options */
    private function post(string $operation, string $url, #[\SensitiveParameter] array $config, #[\SensitiveParameter] array $params, ?array $options = null): ResponseInterface
    {
        $headers = ['Content-Type' => 'application/x-www-form-urlencoded', 'Accept' => 'application/json', 'User-Agent' => $this->userAgent];
        if ($this->clientAuthMethod === 'header') {
            $headers['Authorization'] = 'Basic '.base64_encode($config['clientId'].':'.$config['clientSecret']);
        } else {
            $params['client_id'] = $config['clientId'];
            $params['client_secret'] = $config['clientSecret'];
        }
        if (! empty($options['codeVerifier'])) {
            $params['code_verifier'] = $options['codeVerifier'];
        }
        $params = array_replace($params, $options['additionalParams'] ?? []);
        $body = strtr(http_build_query($params, '', '&', PHP_QUERY_RFC3986), ['%21' => '!', '%2A' => '*', '%27' => "'", '%28' => '(', '%29' => ')']);

        return $this->send($operation, $url, 'POST', $headers, $body);
    }

    private static function parse(ResponseInterface $response, string $operation): mixed
    {
        $body = (string) $response->getBody();
        if (! str_contains(strtolower($response->getHeaderLine('content-type')), 'application/json')) {
            return $body;
        }
        if (! json_validate($body)) {
            throw new RuntimeException("OAuth $operation returned invalid JSON.");
        }

        return json_decode($body, false, flags: JSON_THROW_ON_ERROR);
    }

    /** @return array<string,mixed> */
    private function tokens(ResponseInterface $response): array
    {
        $result = self::parse($response, 'token exchange');
        if (is_string($result) && ! str_contains(strtolower($response->getHeaderLine('content-type')), 'application/json')) {
            $fields = [];
            foreach (explode('&', $result) as $pair) {
                [$k,$v] = array_pad(explode('=', $pair, 2), 2, '');
                $fields[urldecode($k)] = urldecode($v);
            }
            $result = (object) $fields;
        }
        if (! is_object($result) || ! empty($result->error)) {
            throw new RuntimeException('OAuth token response reported an error.');
        }
        if (! is_string($result->access_token ?? null) || $result->access_token === '') {
            throw new RuntimeException('OAuth token response is missing access_token.');
        }
        $tokens = ['accessToken' => $result->access_token, 'tokenType' => 'Bearer'];
        foreach (['token_type' => 'tokenType', 'refresh_token' => 'refreshToken', 'scope' => 'scope'] as $name => $key) {
            if (is_string($result->$name ?? null) && $result->$name !== '') {
                $tokens[$key] = $result->$name;
            }
        }
        $ttl = $result->expires_in ?? null;
        if ((is_float($ttl) || is_int($ttl) || is_string($ttl)) && $ttl !== '') {
            $expiry = ($this->nowMs ? ($this->nowMs)() : floor(microtime(true) * 1000)) + (float) $ttl * 1000;
            if (! is_numeric($ttl) || ! is_finite($expiry) || $ttl < 0 || abs($expiry) > 8.64e15) {
                throw new RuntimeException('OAuth token response has invalid expiration.');
            }
            $tokens['expiresIn'] = $ttl + 0;
            $tokens['expiresAt'] = \DateTimeImmutable::createFromTimestamp(((int) $expiry) / 1000)->format('Y-m-d\TH:i:s.v\Z');
        }

        return $tokens;
    }

    /** @param array<string,mixed> $config
     * @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function getToken(#[\SensitiveParameter] array $config, #[\SensitiveParameter] string $code, ?array $options = null): array
    {
        return $this->tokens($this->post('token request', $config['tokenUrl'], $config, ['grant_type' => 'authorization_code', 'code' => $code, 'redirect_uri' => $config['redirectUri']], $options));
    }

    /** @param array<string,mixed> $config
     * @return array<string,mixed> */
    public function refreshToken(#[\SensitiveParameter] array $config, #[\SensitiveParameter] string $token): array
    {
        return $this->tokens($this->post('refresh request', $config['tokenUrl'], $config, ['grant_type' => 'refresh_token', 'refresh_token' => $token]));
    }

    /** @param array<string,mixed> $tokens
     * @param array<string,mixed>|null $options */
    public function request(#[\SensitiveParameter] array $tokens, string $url, ?array $options = null): mixed
    {
        $headers = array_replace(['Authorization' => $tokens['tokenType'].' '.$tokens['accessToken'], 'User-Agent' => $this->userAgent], $options['headers'] ?? []);
        $body = null;
        if (array_key_exists('body', $options ?? [])) {
            $headers['Content-Type'] = $options['contentType'] ?? 'application/json';
            $body = is_string($options['body']) ? $options['body'] : json_encode($options['body'], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
        }

        return self::parse($this->send('request', $url, $options['method'] ?? 'GET', $headers, $body), 'resource request');
    }

    /** @param array<string,mixed> $config */
    public function revokeToken(#[\SensitiveParameter] array $config, #[\SensitiveParameter] string $token): void
    {
        if (empty($config['revocationUrl'])) {
            throw new RuntimeException('Token revocation URL not configured for this provider.');
        }
        $this->post('revocation', $config['revocationUrl'], $config, compact('token'))->getBody()->close();
    }
}
