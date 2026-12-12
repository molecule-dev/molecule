<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Firebase\JWT\JWT;
use Firebase\JWT\Key;
use UnexpectedValueException;

final readonly class WebCryptoJwt
{
    public function __construct(#[\SensitiveParameter] private string $secret, private int $expiresInSeconds = 604800)
    {
        if (strlen($secret) < 32) {
            throw new \InvalidArgumentException('JWT signing requires a secret of at least 32 bytes.');
        }
        if ($expiresInSeconds <= 0 || $expiresInSeconds > 9007199254740991) {
            throw new \InvalidArgumentException('JWT lifetime must be a positive integer in seconds.');
        }
    }

    /** @param array<string,mixed> $payload */
    public function signAsync(array $payload): string
    {
        $payload['iat'] = time();
        $payload['exp'] = $payload['iat'] + $this->expiresInSeconds;

        return JWT::encode($payload, $this->secret, 'HS256');
    }

    /** @return array<string,mixed> */
    public function verifyAsync(#[\SensitiveParameter] string $token): array
    {
        $headers = new \stdClass;
        $claims = JWT::decode($token, new Key($this->secret, 'HS256'), $headers);
        if ($headers === null || ! is_string($headers->typ ?? null) || ! in_array(strtolower($headers->typ), ['jwt', 'application/jwt'], true) || isset($headers->crit) || ! is_numeric($claims->iat ?? null) || ! is_numeric($claims->exp ?? null) || is_string($claims->exp) || is_string($claims->iat)) {
            throw new UnexpectedValueException('Invalid JWT claims.');
        }

        return json_decode(json_encode($claims, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @return array<string,mixed>|null */
    public function decode(#[\SensitiveParameter] string $token): ?array
    {
        $parts = explode('.', $token);
        if (count($parts) !== 3) {
            return null;
        }
        $raw = JWT::urlsafeB64Decode($parts[1]);

        return is_object(json_decode($raw)) ? json_decode($raw, true) : null;
    }
}
