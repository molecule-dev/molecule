<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Illuminate\Database\Connection;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use PDO;
use RuntimeException;

/**
 * Per-device hashed bearer token resource with scopes, masking, constant-time verification, rotation, revocation, listing, and last-used IP tracking (`@molecule/api-resource-device-auth-token`).
 */
final readonly class DeviceAuthTokenResource
{
    public const string TABLE = 'device_auth_tokens';

    public const string DEFAULT_PREFIX = 'dvt_';

    public const int PLAINTEXT_BYTES = 32;

    public const int MASKED_TAIL_LENGTH = 4;

    public const int CURRENT_HASH_VERSION = 1;

    private Database $database;

    public function __construct(private Bonds $bonds)
    {
        $this->database = new Database($bonds);
    }

    public static function schemaSql(): string
    {
        return <<<'SQL'
CREATE TABLE IF NOT EXISTS "device_auth_tokens" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "device_id" TEXT NOT NULL,
  "hashed_token" TEXT UNIQUE NOT NULL,
  "masked" TEXT NOT NULL,
  "scopes" TEXT NOT NULL DEFAULT '[]',
  "last_used_at" TEXT,
  "last_used_ip" TEXT,
  "expires_at" TEXT,
  "revoked_at" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS "device_auth_tokens_device_created_index" ON "device_auth_tokens" ("device_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "device_auth_tokens_revokedAt_index" ON "device_auth_tokens" ("revoked_at");
CREATE INDEX IF NOT EXISTS "device_auth_tokens_expiresAt_index" ON "device_auth_tokens" ("expires_at");
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /** @return array{name:string,tableName:string,schema:array<string,mixed>} */
    public static function resource(): array
    {
        return [
            'name' => 'DeviceAuthToken',
            'tableName' => self::TABLE,
            'schema' => [
                'type' => 'object',
                'additionalProperties' => false,
                'properties' => [
                    'id' => ['type' => 'string'],
                    'device_id' => ['type' => 'string'],
                    'hashed_token' => ['type' => 'string'],
                    'masked' => ['type' => 'string'],
                    'scopes' => ['type' => 'array', 'items' => ['type' => 'string']],
                    'last_used_at' => ['type' => 'string', 'nullable' => true],
                    'last_used_ip' => ['type' => 'string', 'nullable' => true],
                    'expires_at' => ['type' => 'string', 'nullable' => true],
                    'created_at' => ['type' => 'string'],
                    'revoked_at' => ['type' => 'string', 'nullable' => true],
                    'version' => ['type' => 'integer'],
                ],
                'required' => ['device_id', 'hashed_token', 'masked', 'scopes', 'version'],
            ],
        ];
    }

    public static function generatePlaintextToken(string $prefix = self::DEFAULT_PREFIX): string
    {
        $random = rtrim(strtr(base64_encode(random_bytes(self::PLAINTEXT_BYTES)), '+/', '-_'), '=');

        return $prefix.$random;
    }

    public static function hashPlaintextToken(string $plaintext): string
    {
        return hash('sha256', $plaintext);
    }

    public static function maskPlaintextToken(string $plaintext, ?string $prefix = null): string
    {
        $resolvedPrefix = $prefix ?? self::inferPrefix($plaintext);
        $tail = substr($plaintext, -self::MASKED_TAIL_LENGTH);

        return $resolvedPrefix."\u{2026}".$tail;
    }

    public static function constantTimeEqual(string $a, string $b): bool
    {
        $lenA = strlen($a);
        $lenB = strlen($b);
        $length = max($lenA, $lenB);
        $padA = str_pad($a, $length, "\0");
        $padB = str_pad($b, $length, "\0");

        return hash_equals($padA, $padB) && $lenA === $lenB;
    }

    /**
     * @param  array{device_id:string,scopes?:list<string>,expires_at?:DateTimeInterface|string|null,prefix?:string}  $input
     * @return array{token:array<string,mixed>,plaintext:string}
     */
    public function issueToken(array $input): array
    {
        $prefix = $input['prefix'] ?? self::DEFAULT_PREFIX;
        $plaintext = self::generatePlaintextToken($prefix);
        $hashed = self::hashPlaintextToken($plaintext);
        $masked = self::maskPlaintextToken($plaintext, $prefix);

        $expiresAt = null;
        if (isset($input['expires_at'])) {
            $expiresAt = self::toIsoString($input['expires_at']);
        }

        $result = $this->store()->create(self::TABLE, [
            'device_id' => $input['device_id'],
            'hashed_token' => $hashed,
            'masked' => $masked,
            'scopes' => $input['scopes'] ?? [],
            'last_used_at' => null,
            'last_used_ip' => null,
            'expires_at' => $expiresAt,
            'revoked_at' => null,
            'version' => self::CURRENT_HASH_VERSION,
            'created_at' => self::isoNow(),
        ]);

        if (! is_array($result['data'] ?? null)) {
            throw new RuntimeException('Failed to issue device auth token');
        }

        return [
            'token' => self::normalize($result['data']),
            'plaintext' => $plaintext,
        ];
    }

    /** @return array<string,mixed>|null */
    public function verifyToken(string $plaintext): ?array
    {
        $hashed = self::hashPlaintextToken($plaintext);
        $row = $this->store()->findOne(self::TABLE, [
            ['field' => 'hashed_token', 'operator' => '=', 'value' => $hashed],
        ]);
        if ($row === null) {
            return null;
        }

        $storedHash = is_string($row['hashed_token'] ?? null) ? $row['hashed_token'] : '';
        if (! self::constantTimeEqual($storedHash, $hashed)) {
            return null;
        }

        $normalized = self::normalize($row);
        if ($normalized['revoked_at'] !== null) {
            return null;
        }
        if (is_string($normalized['expires_at'])) {
            $expiresMs = self::parseTimestampMs($normalized['expires_at']);
            $nowMs = (int) round(microtime(true) * 1000);
            if ($expiresMs !== null && $expiresMs <= $nowMs) {
                return null;
            }
        }

        return $normalized;
    }

    public function revokeToken(string $tokenId): void
    {
        $this->store()->updateById(self::TABLE, $tokenId, ['revoked_at' => self::isoNow()]);
    }

    public function recordTokenUse(string $tokenId, ?string $ip = null): void
    {
        $data = ['last_used_at' => self::isoNow()];
        if ($ip !== null && $ip !== '') {
            $data['last_used_ip'] = $ip;
        }
        $this->store()->updateById(self::TABLE, $tokenId, $data);
    }

    /** @return list<array<string,mixed>> */
    public function listTokens(string $deviceId): array
    {
        $rows = $this->store()->findMany(self::TABLE, [
            'where' => [['field' => 'device_id', 'operator' => '=', 'value' => $deviceId]],
            'orderBy' => [['field' => 'created_at', 'direction' => 'desc']],
        ]);

        return array_map(self::normalize(...), $rows);
    }

    /** @return array{token:array<string,mixed>,plaintext:string} */
    public function rotateToken(string $tokenId): array
    {
        $existing = $this->store()->findById(self::TABLE, $tokenId);
        if ($existing === null) {
            throw new RuntimeException('Device auth token not found');
        }

        $this->store()->updateById(self::TABLE, $tokenId, ['revoked_at' => self::isoNow()]);

        $previous = self::normalize($existing);
        /** @var list<string> $scopes */
        $scopes = $previous['scopes'];

        return $this->issueToken([
            'device_id' => (string) $previous['device_id'],
            'scopes' => $scopes,
            'expires_at' => is_string($previous['expires_at']) ? $previous['expires_at'] : null,
        ]);
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    private static function inferPrefix(string $plaintext): string
    {
        if (preg_match('/^([a-z]+(?:_[a-z]+)*_)/', $plaintext, $matches) === 1) {
            return $matches[1];
        }

        return self::DEFAULT_PREFIX;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalize(array $row): array
    {
        return [
            'id' => (string) ($row['id'] ?? ''),
            'device_id' => (string) ($row['device_id'] ?? ''),
            'hashed_token' => (string) ($row['hashed_token'] ?? ''),
            'masked' => (string) ($row['masked'] ?? ''),
            'scopes' => self::toScopes($row['scopes'] ?? null),
            'last_used_at' => self::toIsoNullable($row['last_used_at'] ?? null),
            'last_used_ip' => isset($row['last_used_ip']) ? (string) $row['last_used_ip'] : null,
            'expires_at' => self::toIsoNullable($row['expires_at'] ?? null),
            'created_at' => self::toIsoNullable($row['created_at'] ?? null) ?? '1970-01-01T00:00:00.000Z',
            'revoked_at' => self::toIsoNullable($row['revoked_at'] ?? null),
            'version' => 1,
        ];
    }

    /** @return list<string> */
    private static function toScopes(mixed $value): array
    {
        if (is_array($value)) {
            $out = [];
            foreach ($value as $item) {
                if (is_scalar($item)) {
                    $out[] = (string) $item;
                }
            }

            return $out;
        }
        if (is_string($value)) {
            $decoded = json_decode($value, true);
            if (is_array($decoded)) {
                $out = [];
                foreach ($decoded as $item) {
                    if (is_scalar($item)) {
                        $out[] = (string) $item;
                    }
                }

                return $out;
            }
        }

        return [];
    }

    private static function toIsoString(DateTimeInterface|string $value): string
    {
        if ($value instanceof DateTimeInterface) {
            return DateTimeImmutable::createFromInterface($value)
                ->setTimezone(new DateTimeZone('UTC'))
                ->format('Y-m-d\TH:i:s.v\Z');
        }

        $parsed = self::parseDateTime($value);

        return $parsed !== null ? $parsed->format('Y-m-d\TH:i:s.v\Z') : $value;
    }

    private static function toIsoNullable(mixed $value): ?string
    {
        if ($value === null || $value === '') {
            return null;
        }
        if ($value instanceof DateTimeInterface) {
            return self::toIsoString($value);
        }
        if (is_string($value)) {
            return self::toIsoString($value);
        }

        return null;
    }

    private static function parseDateTime(string $value): ?DateTimeImmutable
    {
        try {
            return (new DateTimeImmutable($value, new DateTimeZone('UTC')))
                ->setTimezone(new DateTimeZone('UTC'));
        } catch (\Throwable) {
            return null;
        }
    }

    private static function parseTimestampMs(string $value): ?int
    {
        $dt = self::parseDateTime($value);
        if ($dt === null) {
            return null;
        }

        return (int) $dt->format('Uv');
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
