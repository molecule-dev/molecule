<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

abstract class OAuthProvider
{
    protected bool $stateFirst {get => false; }

    protected bool $numericId {get => false; }

    protected bool $responseType {get => true; }

    protected bool $pkce {get => true; }

    protected bool $grant {get => true; }

    protected bool $subject {get => false; }

    protected bool $basic {get => false; }

    protected bool $responseFirst {get => false; }

    protected bool $grantFirst {get => false; }

    abstract public string $serverName {get; }

    abstract protected string $authorize {get; }

    abstract protected string $token {get; }

    abstract protected string $user {get; }

    abstract protected string $scope {get; }

    abstract protected string $label {get; }

    /** @param array<string,string> $config */
    public function __construct(private readonly ClientInterface $http, #[\SensitiveParameter] private readonly array $config = []) {}

    protected function option(string $name, string $fallback = ''): string
    {
        return $this->config[$name] ?? (env('OAUTH_'.strtoupper($this->serverName).'_'.$name) ?: $fallback);
    }

    private static function validEndpoint(string $url): bool
    {
        $p = parse_url($url);

        return $p && isset($p['host']) && in_array($p['scheme'] ?? '', ['https', 'http'], true) && ! isset($p['user']) && ! isset($p['pass']) && ! preg_match('/[\x00-\x20\\\\]/', $url);
    }

    /** @param array<string,string|null> $params */
    private static function form(array $params): string
    {
        return str_replace('%2A', '*', http_build_query(array_filter($params, static fn ($v) => $v !== null && $v !== ''), '', '&'));
    }

    /** @param array{redirectUri?:string,state:string,codeChallenge?:string,codeChallengeMethod?:string} $options */
    public function getAuthorizeUrl(array $options): ?string
    {
        $client = $this->option('CLIENT_ID');
        if ($client === '') {
            return null;
        }
        if (trim($options['state']) === '') {
            throw new RuntimeException('OAuth state is required');
        }
        $url = $this->option('AUTHORIZE_URL', $this->authorize);
        if (! self::validEndpoint($url)) {
            throw new RuntimeException('OAuth authorize endpoint requires HTTP or HTTPS');
        }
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
        if ($this->responseFirst) {
            $params['response_type'] = 'code';
        }
        $params['client_id'] = $client;
        if (($options['redirectUri'] ?? '') !== '') {
            $params['redirect_uri'] = $options['redirectUri'];
        }
        if ($this->responseType) {
            $params['response_type'] = 'code';
        }
        if ($this->stateFirst) {
            $params['state'] = $options['state'];
        }
        $params['scope'] = $this->scope;
        $params['state'] = $options['state'];
        if ($this->pkce && ($options['codeChallenge'] ?? '') !== '') {
            $params['code_challenge'] = $options['codeChallenge'];
            $params['code_challenge_method'] = $options['codeChallengeMethod'] ?? 'S256';
        }

        return $base.'?'.self::form($params).(isset($parts[1]) ? '#'.$parts[1] : '');
    }

    /** @param array<string,mixed> $error */
    protected function rejected(array $error): bool
    {
        return ($error['error'] ?? null) === 'invalid_grant';
    }

    protected function userUrl(string $url): string
    {
        return $url;
    }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    protected function unwrap(array $data): array
    {
        return $data;
    }

    /** @param array<string,mixed> $result */
    protected function accessToken(array $result): mixed
    {
        return $result['access_token'] ?? null;
    }

    /** @param array<string,string> $headers
     * @return array<string,mixed>|null */
    private function fetch(string $url, #[\SensitiveParameter] array $headers, #[\SensitiveParameter] ?string $body = null): ?array
    {
        $json = $this->requestJson($url, $headers, $body);
        if ($json === null) {
            return null;
        }
        $record = [];
        foreach ($json as $key => $value) {
            if (! is_string($key)) {
                throw new RuntimeException('Invalid OAuth response.');
            }
            $record[$key] = $value;
        }

        return $record;
    }

    /** @param array<string,string> $headers
     * @return array<array-key,mixed>|null */
    protected function requestJson(string $url, #[\SensitiveParameter] array $headers, #[\SensitiveParameter] ?string $body = null): ?array
    {
        if (! self::validEndpoint($url)) {
            throw new RuntimeException('OAuth endpoint requires HTTP or HTTPS');
        }
        try {
            $response = $this->http->request($body === null ? 'GET' : 'POST', $url, ['headers' => $headers + ['accept' => 'application/json'], 'body' => $body, 'timeout' => 15, 'allow_redirects' => false, 'http_errors' => false]);
            $status = $response->getStatusCode();
            $data = json_decode((string) $response->getBody(), true);
        } catch (Throwable) {
            throw new RuntimeException('OAuth transport failed.');
        }
        if ($body !== null && $status === 400 && is_array($data) && $this->rejected($data)) {
            return null;
        }
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException('OAuth request failed ('.$status.').', $status);
        }
        if (! is_array($data)) {
            throw new RuntimeException('Invalid OAuth response.');
        }

        return $data;
    }

    /** @return array<string,mixed>|null */
    public function verify(#[\SensitiveParameter] string $code, #[\SensitiveParameter] ?string $codeVerifier = null, ?string $redirectUri = null): ?array
    {
        $client = $this->option('CLIENT_ID');
        $secret = $this->option('CLIENT_SECRET');
        if ($client === '' || $secret === '') {
            throw new RuntimeException('The OAuth client ID and secret are required');
        }
        $headers = ['content-type' => 'application/x-www-form-urlencoded'];
        $params = ['client_id' => $client];
        if ($this->basic) {
            $headers['Authorization'] = 'Basic '.base64_encode($client.':'.$secret);
        } else {
            $params['client_secret'] = $secret;
        }
        $params['code'] = $code;
        if ($this->pkce) {
            $params['code_verifier'] = $codeVerifier;
        }
        if ($this->grant) {
            $params['grant_type'] = 'authorization_code';
        }
        $params['redirect_uri'] = $redirectUri ?: env('APP_ORIGIN');
        if ($this->grantFirst) {
            $params = array_replace(array_fill_keys(['grant_type', 'code', 'redirect_uri', 'client_id', 'client_secret'], null), $params);
        }
        $result = $this->fetch($this->option('TOKEN_URL', $this->token), $headers, self::form($params));
        $token = $this->accessToken($result ?? []);
        if (! $token) {
            return null;
        }
        if (! is_string($token) || ! preg_match('/^[\x21-\x7e]+$/D', $token)) {
            throw new RuntimeException('Invalid OAuth access token');
        }
        $url = $this->option('USER_URL', $this->user);
        $data = $this->unwrap($this->fetch($this->userUrl($url), ['authorization' => 'Bearer '.$token]) ?? []);
        $id = $data[$this->subject ? 'sub' : 'id'] ?? null;
        if ($this->numericId && is_int($id) && $id > 0 && $id <= 9007199254740991) {
            $id = (string) $id;
        }
        if (! is_string($id) || trim($id) === '') {
            throw new RuntimeException($this->label.' profile has no valid user ID');
        }
        $email = $this->resolveEmail(self::text($data['email'] ?? null), $token);

        return array_filter($this->profile($data, $id, $email) + ['email' => $email, 'oauthServer' => $this->serverName, 'oauthId' => $id, 'oauthData' => $data], static fn ($v) => $v !== null);
    }

    protected function resolveEmail(?string $public, #[\SensitiveParameter] string $token): ?string
    {
        return $public;
    }

    protected static function text(mixed $value): ?string
    {
        return is_string($value) && $value !== '' ? $value : null;
    }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    abstract protected function profile(array $data, string $id, ?string $email): array;
}
