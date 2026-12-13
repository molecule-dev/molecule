<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use RuntimeException;
use Throwable;

/**
 * Tokenized email/sms/webhook subscriber resource with double opt-in
 * confirmation, one-click unsubscribe, and admin-gated PII endpoints
 * (`@molecule/api-resource-subscriber`).
 */
final class SubscriberResource
{
    public const string PERMISSION_ACTION = 'manage';

    public const string PERMISSION_RESOURCE = 'subscriber';

    public const string ADMIN_PERMISSION = 'subscriber:manage';

    /** @var list<string> */
    public const array CHANNELS = ['email', 'sms', 'webhook'];

    /** @var list<string> */
    public const array STATUSES = ['pending', 'confirmed', 'unsubscribed'];

    private const int DEFAULT_LIMIT = 20;

    private const int MAX_LIMIT = 100;

    private Database $database;

    private I18n $i18n;

    public function __construct(private readonly Bonds $bonds, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    /** @return list<string> */
    public static function schemaSql(string $driver = 'sqlite'): array
    {
        $now = $driver === 'pgsql' ? 'now()' : "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
        $uuid = $driver === 'pgsql' ? 'UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL' : 'TEXT PRIMARY KEY NOT NULL';
        $json = $driver === 'pgsql' ? 'JSONB' : 'TEXT';
        $ts = $driver === 'pgsql' ? 'TIMESTAMPTZ' : 'TEXT';

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "subscribers" (
              "id" {$uuid},
              "channel" TEXT NOT NULL CHECK ("channel" IN ('email', 'sms', 'webhook')),
              "address" TEXT NOT NULL,
              "topic" TEXT,
              "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'confirmed', 'unsubscribed')),
              "confirmToken" TEXT NOT NULL,
              "unsubscribeToken" TEXT NOT NULL,
              "metadata" {$json},
              "confirmedAt" {$ts},
              "unsubscribedAt" {$ts},
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now}
            )
            SQL,
            'CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_channel_address_topic" ON "subscribers" ("channel", "address", COALESCE("topic", \'\'))',
            'CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_confirmToken" ON "subscribers" ("confirmToken")',
            'CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_unsubscribeToken" ON "subscribers" ("unsubscribeToken")',
            'CREATE INDEX IF NOT EXISTS "idx_subscribers_status" ON "subscribers" ("status")',
            'CREATE INDEX IF NOT EXISTS "idx_subscribers_topic" ON "subscribers" ("topic")',
        ];
    }

    public function createTables(?string $driver = null): void
    {
        $pool = $this->database->getPool();
        $resolved = $driver ?? $pool->getDriverName();
        foreach (self::schemaSql($resolved) as $sql) {
            $pool->statement($sql);
        }
    }

    public static function generateToken(int $byteLength = 32): string
    {
        $len = max(1, $byteLength);

        return rtrim(strtr(base64_encode(random_bytes($len)), '+/', '-_'), '=');
    }

    public static function isSubscriberChannel(mixed $value): bool
    {
        return is_string($value) && in_array($value, self::CHANNELS, true);
    }

    public static function isSubscriberStatus(mixed $value): bool
    {
        return is_string($value) && in_array($value, self::STATUSES, true);
    }

    public static function isValidAddress(string $channel, string $address): bool
    {
        if ($address === '') {
            return false;
        }

        return match ($channel) {
            'email' => preg_match('/^[^\s@]+@[^\s@]+\.[^\s@]+$/', $address) === 1,
            'sms' => preg_match('/^\+?[1-9]\d{6,14}$/', $address) === 1,
            'webhook' => preg_match('/^https?:\/\/.+/i', $address) === 1,
            default => false,
        };
    }

    /** @return array<string,mixed>|null */
    public static function parseMetadata(mixed $raw): ?array
    {
        if ($raw === null) {
            return null;
        }
        if (is_array($raw)) {
            return $raw;
        }
        if (! is_string($raw)) {
            return null;
        }
        try {
            $parsed = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);

            return is_array($parsed) ? $parsed : null;
        } catch (Throwable) {
            return null;
        }
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toPublicSubscriber(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'channel' => (string) $row['channel'],
            'address' => (string) $row['address'],
            'topic' => isset($row['topic']) ? (string) $row['topic'] : null,
            'status' => (string) $row['status'],
            'metadata' => self::parseMetadata($row['metadata'] ?? null),
            'confirmedAt' => isset($row['confirmedAt']) ? (string) $row['confirmedAt'] : null,
            'unsubscribedAt' => isset($row['unsubscribedAt']) ? (string) $row['unsubscribedAt'] : null,
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
        ];
    }

    /** @param array<string,mixed>|null $session */
    public function isSubscriberAdmin(?array $session): bool
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return false;
        }
        if (self::sessionClaimIsAdmin($session)) {
            return true;
        }

        $permissions = $this->bonds->get('permissions');
        if (is_object($permissions) && is_callable([$permissions, 'can'])) {
            try {
                $can = [$permissions, 'can'];

                return $can("user:{$userId}", self::PERMISSION_ACTION, self::PERMISSION_RESOURCE) === true;
            } catch (Throwable $error) {
                $this->bonds->getLogger()->debug('Subscriber permissions check unavailable; denying access (fail-closed)', [
                    'error' => $error,
                    'userId' => $userId,
                ]);
            }
        }

        return false;
    }

    /**
     * Dispatch an HTTP request against the subscriber routes.
     *
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed,headers?:array<string,string>}
     */
    public function handle(
        string $method,
        string $path,
        array $body = [],
        array $query = [],
        ?array $session = null,
    ): array {
        $upper = strtoupper($method);
        $cleanPath = '/'.trim($path, '/');

        if ($cleanPath === '/subscribers' && $upper === 'POST') {
            return $this->subscribeAsAdmin($body, $session);
        }
        if ($cleanPath === '/subscribers' && $upper === 'GET') {
            return $this->list($query, $session);
        }
        if (preg_match('#^/subscribers/confirm/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->confirm($m[1]);
        }
        if (preg_match('#^/subscribers/unsubscribe/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->unsubscribe($m[1]);
        }
        if (preg_match('#^/subscribers/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->read($m[1], $session),
                'DELETE' => $this->del($m[1], $session),
                default => $this->error(404, 'subscriber.error.notFound', 'Subscriber not found'),
            };
        }

        return $this->error(404, 'subscriber.error.notFound', 'Subscriber not found');
    }

    /**
     * Trusted server-side subscribe helper (no HTTP admin gate; returns tokens once).
     *
     * @param  array<string,mixed>  $input
     * @return array{status:int,body:array<string,mixed>}
     */
    public function subscribe(array $input): array
    {
        $channel = $input['channel'] ?? null;
        if (! self::isSubscriberChannel($channel) || ! is_string($channel)) {
            return $this->error(400, 'subscriber.error.invalidChannel', 'channel must be one of: email, sms, webhook');
        }

        $address = $input['address'] ?? null;
        if (! is_string($address) || ! self::isValidAddress($channel, $address)) {
            return $this->error(400, 'subscriber.error.invalidAddress', 'address is not valid for the given channel');
        }

        $topic = isset($input['topic']) && is_string($input['topic']) && $input['topic'] !== '' ? $input['topic'] : null;

        try {
            $store = $this->database->getStore();
            $existing = $store->findOne('subscribers', [
                ['field' => 'channel', 'operator' => '=', 'value' => $channel],
                ['field' => 'address', 'operator' => '=', 'value' => $address],
                $topic === null
                    ? ['field' => 'topic', 'operator' => 'is_null']
                    : ['field' => 'topic', 'operator' => '=', 'value' => $topic],
            ]);
            if ($existing !== null) {
                return $this->error(
                    409,
                    'subscriber.error.alreadyExists',
                    'A subscription already exists for this channel/address/topic',
                );
            }

            $confirmToken = self::generateToken();
            $unsubscribeToken = self::generateToken();

            $result = $store->create('subscribers', [
                'channel' => $channel,
                'address' => $address,
                'topic' => $topic,
                'status' => 'pending',
                'confirmToken' => $confirmToken,
                'unsubscribeToken' => $unsubscribeToken,
                'metadata' => isset($input['metadata']) && is_array($input['metadata'])
                    ? json_encode($input['metadata'], JSON_THROW_ON_ERROR)
                    : null,
                'confirmedAt' => null,
                'unsubscribedAt' => null,
            ]);
            if (! is_array($result['data'] ?? null)) {
                throw new RuntimeException('subscriber row not returned from database');
            }

            $this->bonds->getLogger()->debug('Subscriber created', [
                'subscriberId' => $result['data']['id'],
                'channel' => $channel,
                'topic' => $topic,
            ]);

            return [
                'status' => 201,
                'body' => [
                    'subscriber' => self::toPublicSubscriber($result['data']),
                    'confirmToken' => $confirmToken,
                    'unsubscribeToken' => $unsubscribeToken,
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create subscriber', ['error' => $error]);

            return $this->error(500, 'subscriber.error.createFailed', 'Failed to create subscriber');
        }
    }

    /**
     * Admin-gated subscribe handler.
     *
     * @param  array<string,mixed>  $input
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    public function subscribeAsAdmin(array $input, ?array $session): array
    {
        if (self::sessionUserId($session) === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->isSubscriberAdmin($session)) {
            return $this->error(403, 'subscriber.error.forbidden', 'Admin access required to manage subscribers');
        }

        $res = $this->subscribe($input);
        $res['headers'] = ['Cache-Control' => 'no-store'];

        return $res;
    }

    /** @return array{status:int,body:array<string,mixed>} */
    public function confirm(string $token): array
    {
        if ($token === '') {
            return $this->error(400, 'subscriber.error.tokenRequired', 'Confirmation token is required');
        }

        try {
            $store = $this->database->getStore();
            $row = $store->findOne('subscribers', [
                ['field' => 'confirmToken', 'operator' => '=', 'value' => $token],
            ]);
            if ($row === null) {
                return $this->error(404, 'subscriber.error.invalidToken', 'Invalid or expired confirmation token');
            }
            if ($row['status'] === 'unsubscribed') {
                return $this->error(409, 'subscriber.error.alreadyUnsubscribed', 'This subscription has been unsubscribed');
            }
            if ($row['status'] === 'confirmed') {
                return ['status' => 200, 'body' => self::toPublicSubscriber($row)];
            }

            $now = self::isoNow();
            $store->updateById('subscribers', (string) $row['id'], [
                'status' => 'confirmed',
                'confirmedAt' => $now,
                'updatedAt' => $now,
            ]);
            $this->bonds->getLogger()->debug('Subscriber confirmed', ['subscriberId' => $row['id']]);

            return [
                'status' => 200,
                'body' => self::toPublicSubscriber(array_merge($row, [
                    'status' => 'confirmed',
                    'confirmedAt' => $now,
                    'updatedAt' => $now,
                ])),
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to confirm subscriber', ['error' => $error]);

            return $this->error(500, 'subscriber.error.confirmFailed', 'Failed to confirm subscriber');
        }
    }

    /** @return array{status:int,body:array<string,mixed>} */
    public function unsubscribe(string $token): array
    {
        if ($token === '') {
            return $this->error(400, 'subscriber.error.unsubscribeTokenRequired', 'Unsubscribe token is required');
        }

        try {
            $store = $this->database->getStore();
            $row = $store->findOne('subscribers', [
                ['field' => 'unsubscribeToken', 'operator' => '=', 'value' => $token],
            ]);
            if ($row === null) {
                return $this->error(404, 'subscriber.error.unsubscribeTokenInvalid', 'Invalid or expired unsubscribe token');
            }
            if ($row['status'] === 'unsubscribed') {
                return ['status' => 200, 'body' => self::toPublicSubscriber($row)];
            }

            $now = self::isoNow();
            $store->updateById('subscribers', (string) $row['id'], [
                'status' => 'unsubscribed',
                'unsubscribedAt' => $now,
                'updatedAt' => $now,
            ]);
            $this->bonds->getLogger()->debug('Subscriber unsubscribed', ['subscriberId' => $row['id']]);

            return [
                'status' => 200,
                'body' => self::toPublicSubscriber(array_merge($row, [
                    'status' => 'unsubscribed',
                    'unsubscribedAt' => $now,
                    'updatedAt' => $now,
                ])),
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to unsubscribe subscriber', ['error' => $error]);

            return $this->error(500, 'subscriber.error.unsubscribeFailed', 'Failed to unsubscribe');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function list(array $query, ?array $session): array
    {
        if (self::sessionUserId($session) === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->isSubscriberAdmin($session)) {
            return $this->error(403, 'subscriber.error.forbidden', 'Admin access required to manage subscribers');
        }

        $rawPage = isset($query['page']) && is_numeric($query['page']) ? (int) $query['page'] : 0;
        $page = max(1, $rawPage !== 0 ? $rawPage : 1);
        $rawLimit = isset($query['limit']) && is_numeric($query['limit']) ? (int) $query['limit'] : 0;
        $limit = min(self::MAX_LIMIT, max(1, $rawLimit !== 0 ? $rawLimit : self::DEFAULT_LIMIT));

        $where = [];
        if (array_key_exists('channel', $query) && $query['channel'] !== null) {
            if (! self::isSubscriberChannel($query['channel'])) {
                return $this->error(400, 'subscriber.error.invalidChannel', 'channel must be one of: email, sms, webhook');
            }
            $where[] = ['field' => 'channel', 'operator' => '=', 'value' => $query['channel']];
        }
        if (array_key_exists('status', $query) && $query['status'] !== null) {
            if (! self::isSubscriberStatus($query['status'])) {
                return $this->error(400, 'subscriber.error.invalidStatus', 'status must be one of: pending, confirmed, unsubscribed');
            }
            $where[] = ['field' => 'status', 'operator' => '=', 'value' => $query['status']];
        }
        if (isset($query['topic']) && is_string($query['topic']) && $query['topic'] !== '') {
            $where[] = ['field' => 'topic', 'operator' => '=', 'value' => $query['topic']];
        }

        try {
            $store = $this->database->getStore();
            $total = $store->count('subscribers', $where);
            $rows = $store->findMany('subscribers', [
                'where' => $where,
                'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
                'limit' => $limit,
                'offset' => ($page - 1) * $limit,
            ]);

            return [
                'status' => 200,
                'body' => [
                    'data' => array_map(self::toPublicSubscriber(...), $rows),
                    'total' => $total,
                    'page' => $page,
                    'limit' => $limit,
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list subscribers', ['error' => $error]);

            return $this->error(500, 'subscriber.error.listFailed', 'Failed to list subscribers');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function read(string $id, ?array $session): array
    {
        if (self::sessionUserId($session) === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->isSubscriberAdmin($session)) {
            return $this->error(403, 'subscriber.error.forbidden', 'Admin access required to manage subscribers');
        }
        if ($id === '') {
            return $this->error(400, 'subscriber.error.idRequired', 'Subscriber id is required');
        }

        try {
            $row = $this->database->getStore()->findById('subscribers', $id);
            if ($row === null) {
                return $this->error(404, 'subscriber.error.notFound', 'Subscriber not found');
            }

            return ['status' => 200, 'body' => self::toPublicSubscriber($row)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read subscriber', ['error' => $error, 'id' => $id]);

            return $this->error(500, 'subscriber.error.readFailed', 'Failed to read subscriber');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function del(string $id, ?array $session): array
    {
        if (self::sessionUserId($session) === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->isSubscriberAdmin($session)) {
            return $this->error(403, 'subscriber.error.forbidden', 'Admin access required to manage subscribers');
        }
        if ($id === '') {
            return $this->error(400, 'subscriber.error.idRequired', 'Subscriber id is required');
        }

        try {
            $result = $this->database->getStore()->deleteById('subscribers', $id);
            if ($result['affected'] === 0) {
                return $this->error(404, 'subscriber.error.notFound', 'Subscriber not found');
            }
            $this->bonds->getLogger()->debug('Subscriber deleted', ['subscriberId' => $id]);

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete subscriber', ['error' => $error, 'id' => $id]);

            return $this->error(500, 'subscriber.error.deleteFailed', 'Failed to delete subscriber');
        }
    }

    /** @param array<string,mixed>|null $session */
    private static function sessionClaimIsAdmin(?array $session): bool
    {
        if ($session === null) {
            return false;
        }
        if (($session['isAdmin'] ?? false) === true || ($session['role'] ?? null) === 'admin') {
            return true;
        }
        if (isset($session['roles']) && is_array($session['roles']) && in_array('admin', $session['roles'], true)) {
            return true;
        }
        if (isset($session['permissions']) && is_array($session['permissions'])) {
            return in_array('admin', $session['permissions'], true)
                || in_array(self::ADMIN_PERMISSION, $session['permissions'], true);
        }

        return false;
    }

    /** @param array<string,mixed>|null $session */
    private static function sessionUserId(?array $session): ?string
    {
        $id = $session['userId'] ?? null;

        return is_string($id) && $id !== '' ? $id : null;
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }

    /** @return array{status:int,body:array<string,mixed>} */
    private function error(int $status, string $errorKey, string $defaultValue): array
    {
        return [
            'status' => $status,
            'body' => [
                'error' => $this->i18n->t($errorKey, null, ['defaultValue' => $defaultValue]),
                'errorKey' => $errorKey,
            ],
        ];
    }
}
