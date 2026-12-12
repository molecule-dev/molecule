<?php

declare(strict_types=1);

namespace Molecule\Providers;

use InvalidArgumentException;
use Molecule\Core\Jwt;
use phpseclib4\Crypt\EC;
use phpseclib4\Crypt\RSA;
use Throwable;
use UnexpectedValueException;

final class JsonWebToken
{
    private static function encode(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    private static function unbase(string $part): string
    {
        $raw = base64_decode(strtr($part, '-_', '+/'), true);
        if ($raw === false || self::encode($raw) !== $part) {
            throw new UnexpectedValueException('invalid token');
        }

        return $raw;
    }

    /** @param array<string,mixed> $values */
    private static function serialize(array $values): string
    {
        return self::encode(json_encode((object) $values, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_LINE_TERMINATORS));
    }

    private static function seconds(int|float|string $value): int
    {
        if (! is_string($value)) {
            return (int) $value;
        }
        if (! preg_match('/^(-?(?:\d+)?\.?\d+)\s*(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$/iD', $value, $m)) {
            throw new InvalidArgumentException('Invalid token duration.');
        }
        $unit = strtolower($m[2] ?? 'ms');

        return (int) floor((float) $m[1] * match (true) {
            str_starts_with($unit, 'ms'),str_starts_with($unit, 'milli') => 0.001,
            default => match ($unit[0]) {
                's' => 1,'m' => 60,'h' => 3600,'d' => 86400,'w' => 604800,'y' => 31557600,default => 0.001
            }
        });
    }

    private static function asymmetric(string $alg, #[\SensitiveParameter] string $key, bool $sign): RSA\PrivateKey|RSA\PublicKey|EC\PrivateKey|EC\PublicKey
    {
        $hash = 'sha'.substr($alg, 2);
        if (str_starts_with($alg, 'ES')) {
            $ec = $sign ? EC::loadPrivateKey($key) : EC::loadPublicKey($key);
            if (! ($ec instanceof EC\PrivateKey || $ec instanceof EC\PublicKey) || ! in_array($ec->getCurve(), match ($alg) {
                'ES256' => ['secp256r1', 'prime256v1', 'nistp256'],'ES384' => ['secp384r1', 'nistp384'],default => ['secp521r1', 'nistp521']
            }, true)) {
                throw new InvalidArgumentException('Wrong EC key curve.');
            }

            return $ec->withHash($hash)->withSignatureFormat('IEEE');
        }
        $rsa = $sign ? RSA::loadPrivateKey($key) : RSA::loadPublicKey($key);
        if (! ($rsa instanceof RSA\PrivateKey || $rsa instanceof RSA\PublicKey) || $rsa->getLength() < 2048) {
            throw new InvalidArgumentException('RSA keys must be at least 2048 bits.');
        }
        $rsa = $rsa->withHash($hash);

        return str_starts_with($alg, 'PS') ? $rsa->withPadding(RSA::SIGNATURE_PSS)->withMGFHash($hash)->withSaltLength(intdiv((int) substr($alg, 2), 8)) : $rsa->withPadding(RSA::SIGNATURE_PKCS1);
    }

    private static function hmac(string $alg, string $data, #[\SensitiveParameter] string $key): string
    {
        if (str_contains($key, '-----BEGIN ') || strlen($key) < 32) {
            throw new InvalidArgumentException('JWT signing requires a secret of at least 32 bytes.');
        }

        return hash_hmac('sha'.substr($alg, 2), $data, $key, true);
    }

    /** @param array<string,mixed> $payload
     * @param array<string,mixed> $options */
    public function sign(array $payload, array $options = [], #[\SensitiveParameter] string $privateKey = ''): string
    {
        if ($privateKey === '') {
            throw new InvalidArgumentException('JWT private key is required for signing: call sign() from @molecule/api-jwt, which passes JWT_PRIVATE_KEY, or pass the key as the third argument of getProvider().sign().');
        }
        $header = $options['header'] ?? [];
        if (! is_array($header) || array_key_exists('__proto__', $header)) {
            throw new InvalidArgumentException('Invalid JWT signing header.');
        }
        $alg = $options['algorithm'] ?? $header['alg'] ?? 'HS256';
        if (! in_array($alg, Jwt::ALGORITHMS, true)) {
            throw new InvalidArgumentException('JWT signing requires a supported signature algorithm.');
        }
        if (array_key_exists('alg', $header) && $header['alg'] !== $alg) {
            throw new InvalidArgumentException('JWT header algorithm must match the signing algorithm.');
        }
        $head = ['alg' => $alg, 'typ' => 'JWT'];
        if (isset($options['keyid'])) {
            $head['kid'] = $options['keyid'];
        }
        $head = array_replace($head, $header);
        foreach (['iat', 'nbf', 'exp'] as $name) {
            if (array_key_exists($name, $payload) && ! is_int($payload[$name]) && ! is_float($payload[$name])) {
                throw new InvalidArgumentException('"'.$name.'" should be a number of seconds');
            }
        }
        $payload['iat'] = ($payload['iat'] ?? 0) ?: time();
        foreach (['notBefore' => 'nbf', 'expiresIn' => 'exp', 'audience' => 'aud', 'issuer' => 'iss', 'subject' => 'sub', 'jwtid' => 'jti'] as $option => $claim) {
            if (! isset($options[$option])) {
                continue;
            }
            if (array_key_exists($claim, $payload)) {
                throw new InvalidArgumentException('Bad "'.$option.'" option the payload already has an "'.$claim.'" property.');
            }
            $payload[$claim] = in_array($claim, ['nbf', 'exp'], true) ? $payload['iat'] + self::seconds($options[$option]) : $options[$option];
        }
        $data = self::serialize($head).'.'.self::serialize($payload);
        if (str_starts_with($alg, 'HS')) {
            $sig = self::hmac($alg, $data, $privateKey);
        } else {
            $key = self::asymmetric($alg, $privateKey, true);
            if (! $key instanceof RSA\PrivateKey && ! $key instanceof EC\PrivateKey) {
                throw new InvalidArgumentException('Invalid private key.');
            }
            $sig = $key->sign($data);
            if (! is_string($sig)) {
                throw new InvalidArgumentException('Invalid signature format.');
            }
        }

        return $data.'.'.self::encode($sig);
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed>|null */
    public function decode(#[\SensitiveParameter] string $token, array $options = []): ?array
    {
        $parts = explode('.', $token);
        if (count($parts) !== 3) {
            return null;
        }
        try {
            $header = json_decode(self::unbase($parts[0]), true);
            $payload = json_decode(self::unbase($parts[1]), true);
            if (! is_array($header) || ! is_array($payload)) {
                return null;
            }

            return ($options['complete'] ?? false) ? compact('header', 'payload') + ['signature' => $parts[2]] : $payload;
        } catch (UnexpectedValueException) {
            return null;
        }
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function verify(#[\SensitiveParameter] string $token, array $options = [], #[\SensitiveParameter] string $publicKey = ''): array
    {
        if ($publicKey === '') {
            throw new InvalidArgumentException('JWT public key is required for verification: call verify() from @molecule/api-jwt, which passes JWT_PUBLIC_KEY, or pass the key as the third argument of getProvider().verify().');
        }
        if (array_key_exists('__proto__', $options)) {
            throw new InvalidArgumentException('Invalid JWT verification options.');
        }
        $allowed = $options['algorithms'] ?? (str_contains($publicKey, '-----BEGIN ') ? ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512', 'PS256', 'PS384', 'PS512'] : ['HS256', 'HS384', 'HS512']);
        if (! is_array($allowed) || ! $allowed || ! array_is_list($allowed) || array_any($allowed, fn ($a) => ! in_array($a, Jwt::ALGORITHMS, true))) {
            throw new InvalidArgumentException('JWT algorithms must be a non-empty array of supported signature algorithms.');
        }
        foreach (['issuer', 'audience'] as $name) {
            if (! array_key_exists($name, $options)) {
                continue;
            }
            $list = is_string($options[$name]) ? [$options[$name]] : $options[$name];
            if (! is_array($list) || ! $list || ! array_is_list($list) || array_any($list, fn ($v) => ! is_string($v) || trim($v) === '')) {
                throw new InvalidArgumentException("JWT $name must be a non-empty string or array of non-empty strings.");
            }
        }
        if (array_key_exists('subject', $options) && (! is_string($options['subject']) || trim($options['subject']) === '')) {
            throw new InvalidArgumentException('JWT subject must be a non-empty string.');
        }
        $leeway = $options['clockTolerance'] ?? 0;
        if ((! is_float($leeway) && ! is_int($leeway)) || ! is_finite($leeway) || $leeway < 0) {
            throw new InvalidArgumentException('JWT clock tolerance must be a finite, non-negative number of seconds.');
        }
        if (substr_count($token, '.') !== 2) {
            throw new UnexpectedValueException('jwt malformed');
        }
        $decoded = $this->decode($token, ['complete' => true]) ?? throw new UnexpectedValueException('invalid token');
        $alg = $decoded['header']['alg'] ?? null;
        if (! in_array($alg, $allowed, true)) {
            throw new UnexpectedValueException('invalid algorithm');
        }
        $signature = self::unbase($decoded['signature']);
        $data = substr($token, 0, (int) strrpos($token, '.'));
        try {
            if (str_starts_with($alg, 'HS')) {
                $valid = hash_equals(self::hmac($alg, $data, $publicKey), $signature);
            } else {
                $key = self::asymmetric($alg, $publicKey, false);
                if (! $key instanceof RSA\PublicKey && ! $key instanceof EC\PublicKey) {
                    throw new InvalidArgumentException('Invalid public key.');
                }
                if ($key instanceof EC\PublicKey && strlen($signature) !== 2 * (int) ceil($key->getLength() / 8)) {
                    throw new UnexpectedValueException('invalid signature');
                }
                $valid = $key->verify($data, $signature);
            }
        } catch (Throwable) {
            throw new UnexpectedValueException('invalid signature');
        }
        if (! $valid) {
            throw new UnexpectedValueException('invalid signature');
        }
        $claims = $decoded['payload'];
        $now = time();
        foreach (['nbf', 'exp'] as $claim) {
            if (array_key_exists($claim, $claims) && ! is_int($claims[$claim]) && ! is_float($claims[$claim])) {
                throw new UnexpectedValueException("invalid $claim value");
            }
        }
        if (isset($claims['nbf']) && $claims['nbf'] > $now + $leeway) {
            throw new UnexpectedValueException('jwt not active');
        }
        if (isset($claims['exp']) && $now >= $claims['exp'] + $leeway) {
            throw new UnexpectedValueException('jwt expired');
        }
        foreach (['audience' => 'aud', 'issuer' => 'iss', 'subject' => 'sub'] as $name => $claim) {
            if (! isset($options[$name])) {
                continue;
            }
            $expected = (array) $options[$name];
            $actual = $claims[$claim] ?? null;
            $matches = $claim === 'aud' && is_array($actual) ? array_any($actual, fn ($item) => in_array($item, $expected, true)) : in_array($actual, $expected, true);
            if (! $matches) {
                throw new UnexpectedValueException("jwt $name invalid. expected: ".implode($claim === 'aud' ? ' or ' : ',', $expected));
            }
        }
        if (array_key_exists('maxAge', $options)) {
            $age = $options['maxAge'];
            if (! (is_string($age) && trim($age) !== '') && ! ((is_int($age) || is_float($age)) && is_finite($age))) {
                throw new InvalidArgumentException('JWT maxAge must be a finite number or a non-empty duration.');
            }
            if (! is_int($claims['iat'] ?? null) && ! is_float($claims['iat'] ?? null)) {
                throw new UnexpectedValueException('iat required when maxAge is specified');
            }
            if ($now >= $claims['iat'] + self::seconds($age) + $leeway) {
                throw new UnexpectedValueException('maxAge exceeded');
            }
        }

        return ($options['complete'] ?? false) ? $decoded : $claims;
    }
}
