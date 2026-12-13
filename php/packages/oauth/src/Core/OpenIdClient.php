<?php

declare(strict_types=1);

namespace Molecule\Core;

use Firebase\JWT\JWK;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use SensitiveParameter;
use Throwable;

/** Per-provider signing-key cache with bounded refresh on unknown key IDs. */
abstract class OpenIdClient
{
    public function __construct(private readonly ClientInterface $http, private readonly string $jwksUrl) {}

    /** @var list<array<string,mixed>> */
    private array $keys = [];

    private int $expires = 0;

    private int $rotation = 0;

    /** @return array<string,mixed>|null */
    protected function request(string $url, #[SensitiveParameter] ?string $body = null, #[SensitiveParameter] ?string $token = null): ?array
    {
        $headers = ['accept' => 'application/json'];
        if ($body !== null) {
            $headers['content-type'] = 'application/x-www-form-urlencoded';
        }
        if ($token !== null) {
            $headers['authorization'] = 'Bearer '.$token;
        }
        try {
            $response = $this->http->request($body === null ? 'GET' : 'POST', $url, ['headers' => $headers, 'body' => $body, 'allow_redirects' => false, 'timeout' => 15, 'http_errors' => false]);
            $status = $response->getStatusCode();
            $data = json_decode((string) $response->getBody(), true);
        } catch (Throwable) {
            throw new RuntimeException('OAuth request failed');
        }
        if ($body !== null && $status === 400 && ($data['error'] ?? null) === 'invalid_grant') {
            return null;
        }
        if ($status < 200 || $status >= 300 || ! is_array($data)) {
            throw new RuntimeException('OAuth request failed');
        }

        return $data;
    }

    /** @return array<string,mixed> */
    private function signingKey(string $kid): array
    {
        $now = time();
        foreach ([false, true] as $retry) {
            if ($now >= $this->expires || ($retry && $now >= $this->rotation)) {
                if ($retry) {
                    $this->rotation = $now + 30;
                }
                $keys = $this->request($this->jwksUrl)['keys'] ?? null;
                if (! is_array($keys) || ! array_is_list($keys)) {
                    throw new RuntimeException('Signing key request failed');
                }
                $this->keys = array_values(array_filter($keys, 'is_array'));
                $this->expires = $now + 3600;
            }
            foreach ($this->keys as $key) {
                if (($key['kid'] ?? null) === $kid) {
                    return $key;
                }
            }
        }
        throw new RuntimeException('Unknown signing key');
    }

    /** @return array{array<string,mixed>,array<string,mixed>} */
    protected function verifiedClaims(#[SensitiveParameter] string $token): array
    {
        if (! preg_match('/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/D', $token, $parts)) {
            throw new RuntimeException('Invalid ID token');
        }
        $decode = static fn (string $s): string => base64_decode(strtr($s, '-_', '+/'), true) ?: '';
        $header = json_decode($decode($parts[1]), true);
        if (($header['alg'] ?? null) !== 'RS256' || ! is_string($header['kid'] ?? null) || $header['kid'] === '') {
            throw new RuntimeException('Invalid ID token header');
        }
        $key = $this->signingKey($header['kid']);
        if (($key['kty'] ?? null) !== 'RSA' || ($key['alg'] ?? 'RS256') !== 'RS256' || ($key['use'] ?? 'sig') !== 'sig') {
            throw new RuntimeException('Invalid signing key');
        }
        $public = JWK::parseKey($key, 'RS256')?->getKeyMaterial();
        if (! ($public instanceof \OpenSSLAsymmetricKey) || openssl_verify($parts[1].'.'.$parts[2], $decode($parts[3]), $public, OPENSSL_ALGO_SHA256) !== 1) {
            throw new RuntimeException('ID token signature verification failed');
        }
        $claims = json_decode($decode($parts[2]), true);
        $number = static fn (mixed $v): bool => is_int($v) || (is_float($v) && is_finite($v));
        if (! is_array($claims) || ! is_string($claims['sub'] ?? null) || trim($claims['sub']) === '' || ! $number($claims['exp'] ?? null) || ! $number($claims['iat'] ?? null)) {
            throw new RuntimeException('ID token missing required claims');
        }
        $now = time();
        if ($claims['exp'] <= $now) {
            throw new RuntimeException('ID token expired');
        }
        if (array_key_exists('nbf', $claims) && (! $number($claims['nbf']) || $claims['nbf'] > $now)) {
            throw new RuntimeException('ID token not yet active or invalid nbf');
        }

        return [$claims, $key];
    }
}
