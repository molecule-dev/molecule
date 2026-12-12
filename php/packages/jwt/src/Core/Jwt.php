<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Jwt extends Service
{
    public const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'HS256', 'HS384', 'HS512', 'ES256', 'ES384', 'ES512', 'PS256', 'PS384', 'PS512'];

    protected function category(): string
    {
        return 'jwt';
    }

    protected function missing(): string
    {
        return "No 'jwt' provider bonded. Bond one first using bond('jwt', provider).";
    }

    public static function algorithm(): string
    {
        $alg = env('JWT_ALGORITHM', 'RS256');

        return in_array($alg, self::ALGORITHMS, true) ? $alg : 'RS256';
    }

    public static function expiresTime(): int
    {
        return (int) env('JWT_EXPIRES_TIME', 604800) ?: 604800;
    }

    public static function refreshTime(): int
    {
        return (int) env('JWT_REFRESH_TIME', 3600) ?: 3600;
    }

    private static function key(bool $sign): string
    {
        $key = env($sign ? 'JWT_PRIVATE_KEY' : 'JWT_PUBLIC_KEY');
        if (! $key && ! $sign && ($private = env('JWT_PRIVATE_KEY'))) {
            $handle = @openssl_pkey_get_private(str_replace('\\n', "\n", $private));
            if ($handle) {
                $key = openssl_pkey_get_details($handle)['key'] ?? null;
            }
        }
        if (! $key && ! env('JWT_PRIVATE_KEY')) {
            $key = JwtKeys::read($sign);
        }
        if (! $key) {
            throw new \LogicException($sign ? 'JWT private key not found. Set JWT_PRIVATE_KEY env var or ensure key files exist.' : 'JWT public key not found. Set JWT_PUBLIC_KEY env var or ensure key files exist.');
        }

        return str_replace('\\n', "\n", $key);
    }

    /** @param array<string,mixed> $claims
     * @param array<string,mixed> $options */
    public function sign(array $claims, array $options = [], #[\SensitiveParameter] ?string $key = null): string
    {
        if (is_callable([$this->getProvider(), 'signAsync'])) {
            return $this->forward('signAsync', $claims);
        }

        return $this->forward('sign', $claims, $options + ['algorithm' => self::algorithm(), 'expiresIn' => self::expiresTime()], $key ?? self::key(true));
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function verify(#[\SensitiveParameter] string $token, array $options = [], #[\SensitiveParameter] ?string $key = null): array
    {
        if (is_callable([$this->getProvider(), 'verifyAsync'])) {
            return $this->forward('verifyAsync', $token);
        }

        return $this->forward('verify', $token, $options + ['algorithms' => [self::algorithm()]], $key ?? self::key(false));
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed>|null */
    public function decode(#[\SensitiveParameter] string $token, array $options = []): ?array
    {
        return $this->forward('decode', $token, $options);
    }
}
