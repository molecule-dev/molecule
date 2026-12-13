<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use Molecule\Core\OpenIdClient;
use RuntimeException;
use SensitiveParameter;

final class MicrosoftOAuth extends OpenIdClient
{
    public string $serverName {get => 'microsoft'; }

    private const string PERSONAL = '9188040d-6c67-4c5b-b112-36a304b66dad';

    private const string GRAPH = 'https://graph.microsoft.com/v1.0/me';

    private readonly string $authority;

    private readonly string $tenant;

    private readonly string $client;

    private readonly string $secret;

    private readonly string $scope;

    /** @param array<string,string> $config */
    public function __construct(ClientInterface $http, #[SensitiveParameter] array $config = [])
    {
        $this->tenant = $config['TENANT_ID'] ?? (env('OAUTH_MICROSOFT_TENANT_ID') ?: 'common');
        $this->client = $config['CLIENT_ID'] ?? (env('OAUTH_MICROSOFT_CLIENT_ID') ?: '');
        $this->secret = $config['CLIENT_SECRET'] ?? (env('OAUTH_MICROSOFT_CLIENT_SECRET') ?: '');
        $this->scope = $config['SCOPE'] ?? 'openid email profile User.Read';
        $this->authority = 'https://login.microsoftonline.com/'.rawurlencode($this->tenant);
        parent::__construct($http, $this->authority.'/discovery/v2.0/keys');
    }

    /** @param array<string,string|null> $params */
    private static function form(array $params): string
    {
        return str_replace('%2A', '*', http_build_query(array_filter($params, static fn ($v) => $v !== null && $v !== ''), '', '&'));
    }

    /** @param array<string,string> $options */
    public function getAuthorizeUrl(array $options): ?string
    {
        if ($this->client === '') {
            return null;
        }
        if (trim($options['state'] ?? '') === '') {
            throw new RuntimeException('OAuth state is required');
        }
        $params = ['client_id' => $this->client, 'response_type' => 'code', 'redirect_uri' => $options['redirectUri'] ?? null, 'response_mode' => 'query', 'scope' => $options['scope'] ?? $this->scope, 'state' => $options['state']];
        if (! empty($options['codeChallenge'])) {
            $params['code_challenge'] = $options['codeChallenge'];
            $params['code_challenge_method'] = $options['codeChallengeMethod'] ?? 'S256';
        }

        return $this->authority.'/oauth2/v2.0/authorize?'.self::form($params);
    }

    /** @param array<string,string|null> $fields
     * @return array<string,mixed>|null */
    private function tokens(#[SensitiveParameter] array $fields): ?array
    {
        $response = $this->request($this->authority.'/oauth2/v2.0/token', self::form(['client_id' => $this->client, 'client_secret' => $this->secret] + $fields));
        if ($response === null) {
            return null;
        }
        $token = $response['access_token'] ?? null;
        if (! is_string($token) || ! preg_match('/^[\x21-\x7e]+$/D', $token)) {
            throw new RuntimeException('Microsoft OAuth token response missing access_token');
        }
        $result = ['accessToken' => $token, 'tokenType' => is_string($response['token_type'] ?? null) && $response['token_type'] !== '' ? $response['token_type'] : 'Bearer'];
        foreach (['id_token' => 'idToken', 'refresh_token' => 'refreshToken', 'scope' => 'scope'] as $key => $name) {
            if (is_string($response[$key] ?? null)) {
                $result[$name] = $response[$key];
            }
        }
        $expires = $response['expires_in'] ?? null;
        if (is_int($expires) || is_float($expires)) {
            $result['expiresIn'] = $expires;
        }

        return $result;
    }

    /** @return array<string,mixed>|null */
    public function exchangeCodeForTokens(#[SensitiveParameter] string $code, string $redirectUri, #[SensitiveParameter] ?string $codeVerifier = null): ?array
    {
        return $this->tokens(['code' => $code, 'code_verifier' => $codeVerifier, 'grant_type' => 'authorization_code', 'redirect_uri' => $redirectUri]);
    }

    /** @return array<string,mixed> */
    public function refreshAccessToken(#[SensitiveParameter] string $token): array
    {
        return $this->tokens(['grant_type' => 'refresh_token', 'refresh_token' => $token]) ?? throw new RuntimeException('Microsoft OAuth request failed');
    }

    /** @return array<string,string> */
    public function getUserInfo(#[SensitiveParameter] string $token): array
    {
        if (! preg_match('/^[\x21-\x7e]+$/D', $token)) {
            throw new RuntimeException('Microsoft Graph access token has an invalid format');
        }
        $data = $this->request(self::GRAPH, null, $token);
        $id = $data['id'] ?? null;
        if (! is_string($id) || trim($id) === '') {
            throw new RuntimeException('Microsoft profile has no valid user ID');
        }
        $value = static fn (string $key): string => is_string($data[$key] ?? null) ? $data[$key] : '';
        $email = $value('mail') ?: $value('userPrincipalName');
        $name = $value('displayName') ?: trim($value('givenName').' '.$value('surname'));

        return array_filter(compact('id', 'email', 'name'), static fn ($v) => $v !== '');
    }

    /** @return array<string,mixed>|null */
    public function verify(#[SensitiveParameter] string $code, #[SensitiveParameter] ?string $codeVerifier = null, ?string $redirectUri = null): ?array
    {
        $tokens = $this->exchangeCodeForTokens($code, $redirectUri ?: (env('APP_ORIGIN') ?: ''), $codeVerifier);
        if (! $tokens) {
            return null;
        }
        $user = $this->getUserInfo($tokens['accessToken']);

        return ['username' => ($user['email'] ?? $user['id']).'@microsoft', 'oauthId' => $user['id'], 'emailVerified' => false, 'oauthServer' => $this->serverName, 'oauthData' => $user] + array_intersect_key($user, ['name' => true, 'email' => true]);
    }

    /** @return list<string> */
    public static function allowedIssuers(string $tenant, ?string $tid = null): array
    {
        $authority = strtolower($tenant);
        if (in_array($authority, ['common', 'consumers', 'organizations'], true)) {
            if (! $tid || ! preg_match('/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iD', $tid)) {
                return [];
            }
            $personal = strtolower($tid) === self::PERSONAL;
            if (($authority === 'consumers' && ! $personal) || ($authority === 'organizations' && $personal)) {
                return [];
            }
            $tenant = $tid;
        }

        return ["https://login.microsoftonline.com/$tenant/v2.0", "https://sts.windows.net/$tenant/"];
    }

    /** @return array<string,mixed> */
    public function verifyIdToken(#[SensitiveParameter] string $token): array
    {
        [$claims,$key] = $this->verifiedClaims($token);
        if ($this->client === '' || ($claims['aud'] ?? null) !== $this->client) {
            throw new RuntimeException('ID token audience mismatch');
        }
        $tid = $claims['tid'] ?? null;
        $multi = in_array(strtolower($this->tenant), ['common', 'organizations', 'consumers'], true);
        if (! is_string($tid) || (! $multi && $tid !== $this->tenant)) {
            throw new RuntimeException('ID token tenant mismatch');
        }
        if (! in_array($claims['iss'] ?? null, self::allowedIssuers($this->tenant, $tid), true)) {
            throw new RuntimeException('ID token issuer mismatch');
        }
        if (($multi || array_key_exists('issuer', $key)) && (! is_string($key['issuer'] ?? null) || str_replace('{tenantid}', $tid, $key['issuer']) !== $claims['iss'])) {
            throw new RuntimeException('ID token signing key issuer mismatch');
        }
        $result = ['claims' => $claims] + array_intersect_key($claims, array_flip(['sub', 'iss', 'aud', 'exp', 'iat', 'tid']));
        foreach (['email', 'preferred_username', 'name', 'oid'] as $field) {
            if (is_string($claims[$field] ?? null)) {
                $result[$field] = $claims[$field];
            }
        }

        return $result;
    }
}
