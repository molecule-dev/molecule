<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Firebase\JWT\JWT;
use GuzzleHttp\ClientInterface;
use Molecule\Core\OpenIdClient;
use RuntimeException;
use SensitiveParameter;
use Throwable;

final class AppleOAuth extends OpenIdClient
{
    public string $serverName {get => 'apple'; }

    private const string ISSUER = 'https://appleid.apple.com';

    private const string SCOPE = 'name email';

    /** @param array<string,string> $config */
    public function __construct(ClientInterface $http, #[SensitiveParameter] private readonly array $config = [])
    {
        parent::__construct($http, self::ISSUER.'/auth/keys');
    }

    private function option(string $key, bool $required = true): string
    {
        $name = 'OAUTH_APPLE_'.$key;
        $value = $this->config[$key] ?? env($name);
        if (! is_string($value) || $value === '') {
            if (! $required) {
                return '';
            }
            throw new RuntimeException("$name is not configured.");
        }

        return $value;
    }

    /** @param array<string,string> $params */
    private static function form(array $params): string
    {
        return str_replace('%2A', '*', http_build_query($params, '', '&'));
    }

    /** @param array<string,string> $options */
    public function getAuthorizeUrl(array $options): ?string
    {
        $client = $this->option('CLIENT_ID', false);
        if ($client === '') {
            return null;
        }
        if (trim($options['state'] ?? '') === '') {
            throw new RuntimeException('OAuth state is required');
        }
        $params = ['client_id' => $client];
        $redirect = ($options['redirectUri'] ?? '') ?: env('APP_ORIGIN');
        if ($redirect) {
            $params['redirect_uri'] = $redirect;
        }

        return self::ISSUER.'/auth/authorize?'.self::form($params + ['response_type' => 'code', 'response_mode' => 'form_post', 'scope' => self::SCOPE, 'state' => $options['state']]);
    }

    /** @param array<string,string> $options */
    public function getAuthorizationUrl(array $options): string
    {
        $client = $this->option('CLIENT_ID');
        if (trim($options['state'] ?? '') === '') {
            throw new RuntimeException("getAuthorizationUrl requires a non-empty 'state'.");
        }
        if (empty($options['redirectUri'])) {
            throw new RuntimeException("getAuthorizationUrl requires a non-empty 'redirectUri'.");
        }
        $scope = $options['scope'] ?? self::SCOPE;
        $params = ['client_id' => $client, 'redirect_uri' => $options['redirectUri'], 'response_type' => 'code id_token', 'response_mode' => $options['responseMode'] ?? (preg_match('/\b(name|email)\b/', $scope) ? 'form_post' : 'query'), 'scope' => $scope, 'state' => $options['state']];
        if (! empty($options['nonce'])) {
            $params['nonce'] = $options['nonce'];
        }

        return self::ISSUER.'/auth/authorize?'.self::form($params);
    }

    public function createAppleClientSecret(int $lifetimeSeconds = 300): string
    {
        if ($lifetimeSeconds <= 0 || $lifetimeSeconds > 15777000) {
            throw new RuntimeException('Apple client secret lifetimeSeconds must be > 0 and <= 15777000.');
        }
        $time = time();
        $claims = ['iss' => $this->option('TEAM_ID'), 'iat' => $time, 'exp' => $time + $lifetimeSeconds, 'aud' => self::ISSUER, 'sub' => $this->option('CLIENT_ID')];
        $key = str_replace('\\n', "\n", $this->option('PRIVATE_KEY'));
        $id = $this->option('KEY_ID');
        try {
            return JWT::encode($claims, $key, 'ES256', $id);
        } catch (Throwable) {
            throw new RuntimeException('Failed to sign Apple client-secret JWT.');
        }
    }

    /** @param array<string,string> $grant
     * @return array<string,mixed>|null */
    private function tokens(#[SensitiveParameter] array $grant): ?array
    {
        $body = self::form(['client_id' => $this->option('CLIENT_ID'), 'client_secret' => $this->createAppleClientSecret()] + $grant);
        $data = $this->request(self::ISSUER.'/auth/token', $body);
        if ($data === null) {
            return null;
        }
        foreach (isset($grant['code']) ? ['access_token', 'id_token'] : ['access_token'] as $key) {
            if (! is_string($data[$key] ?? null) || $data[$key] === '') {
                throw new RuntimeException('Apple token response is missing credentials');
            }
        }

        return $data;
    }

    /** @return array<string,mixed>|null */
    public function exchangeCodeForTokens(#[SensitiveParameter] string $code, ?string $redirectUri = null): ?array
    {
        return $this->tokens(['code' => $code, 'grant_type' => 'authorization_code', 'redirect_uri' => $redirectUri ?: (env('APP_ORIGIN') ?: '')]);
    }

    /** @return array<string,mixed> */
    public function refreshAccessToken(#[SensitiveParameter] string $token): array
    {
        return $this->tokens(['grant_type' => 'refresh_token', 'refresh_token' => $token]) ?? throw new RuntimeException('Apple token request failed');
    }

    /** @return array<string,mixed> */
    public function verifyIdToken(#[SensitiveParameter] string $idToken): array
    {
        $client = $this->option('CLIENT_ID');
        [$claims] = $this->verifiedClaims($idToken);
        if (($claims['iss'] ?? null) !== self::ISSUER || ! in_array($client, (array) ($claims['aud'] ?? []), true)) {
            throw new RuntimeException('Invalid Apple ID token issuer or audience');
        }

        return $claims;
    }

    /** @return array<string,mixed> */
    public function getUserInfo(#[SensitiveParameter] string $token): array
    {
        return $this->verifyIdToken($token);
    }

    /** @return array<string,mixed>|null */
    public function verify(#[SensitiveParameter] string $code, #[SensitiveParameter] ?string $codeVerifier = null, ?string $redirectUri = null): ?array
    {
        $tokens = $this->exchangeCodeForTokens($code, $redirectUri);
        if ($tokens === null) {
            return null;
        }
        $claims = $this->verifyIdToken($tokens['id_token']);
        $email = is_string($claims['email'] ?? null) ? $claims['email'] : null;
        $result = ['username' => ($email ?: $claims['sub']).'@apple', 'emailVerified' => $email !== null && in_array($claims['email_verified'] ?? null, [true, 'true'], true), 'oauthServer' => 'apple', 'oauthId' => $claims['sub'], 'oauthData' => $claims];
        if ($email !== null) {
            $result['email'] = $email;
        }

        return $result;
    }
}
