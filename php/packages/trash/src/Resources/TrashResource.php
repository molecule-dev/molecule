<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use RuntimeException;
use Throwable;

/**
 * Polymorphic soft-delete + restore + purge + retention expiry resource with
 * owner-scoped routes and opt-in admin widening (`@molecule/api-trash`).
 */
final class TrashResource
{
    public const string TABLE = 'trashedItems';

    public const string PERMISSION_ACTION = 'manage';

    public const string PERMISSION_RESOURCE = 'trash';

    public const string ADMIN_PERMISSION = 'trash:manage';

    private const int MAX_TTL_MS = 3_153_600_000_000;

    private const int MAX_LIST_LIMIT = 500;

    private Database $database;

    private I18n $i18n;

    /** @var array<string,Closure(mixed,array<string,mixed>):void> */
    private array $restoreCallbacks = [];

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
        $ts = $driver === 'pgsql' ? 'TIMESTAMPTZ' : 'TEXT';
        $json = $driver === 'pgsql' ? 'JSONB' : 'TEXT';

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "trashedItems" (
              "id" {$uuid},
              "resourceType" VARCHAR(255) NOT NULL,
              "resourceId" VARCHAR(255) NOT NULL,
              "userId" TEXT,
              "snapshot" {$json} NOT NULL,
              "reason" TEXT,
              "trashedAt" {$ts} NOT NULL DEFAULT {$now},
              "expiresAt" {$ts},
              "restoredAt" {$ts},
              "restoredBy" TEXT,
              "purgedAt" {$ts},
              CONSTRAINT "uq_trashed_items_resource_active" UNIQUE ("resourceType", "resourceId", "trashedAt")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_trashed_items_user" ON "trashedItems" ("userId")',
            'CREATE INDEX IF NOT EXISTS "idx_trashed_items_trashed_at" ON "trashedItems" ("trashedAt")',
            'CREATE INDEX IF NOT EXISTS "idx_trashed_items_expires_at" ON "trashedItems" ("expiresAt")',
            'CREATE INDEX IF NOT EXISTS "idx_trashed_items_restored_at" ON "trashedItems" ("restoredAt")',
            'CREATE INDEX IF NOT EXISTS "idx_trashed_items_purged_at" ON "trashedItems" ("purgedAt")',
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

    /** @param callable(mixed,array<string,mixed>):void $callback */
    public function registerRestoreCallback(string $resourceType, callable $callback): void
    {
        $this->restoreCallbacks[$resourceType] = Closure::fromCallable($callback);
    }

    /** @return (Closure(mixed,array<string,mixed>):void)|null */
    public function getRestoreCallback(string $resourceType): ?Closure
    {
        return $this->restoreCallbacks[$resourceType] ?? null;
    }

    public function unregisterRestoreCallback(string $resourceType): bool
    {
        if (! isset($this->restoreCallbacks[$resourceType])) {
            return false;
        }
        unset($this->restoreCallbacks[$resourceType]);

        return true;
    }

    public function clearRestoreCallbacks(): void
    {
        $this->restoreCallbacks = [];
    }

    /** @param array<string,mixed>|null $session */
    public static function isTrashAdmin(?array $session): bool
    {
        if ($session === null || self::sessionUserId($session) === null) {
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

    /**
     * Soft-delete a resource by capturing its snapshot in the trash table.
     *
     * @param  array{resourceType:string,resourceId:string,snapshot:mixed,userId?:?string,reason?:?string,ttlMs?:?int}  $input
     * @return array<string,mixed>
     */
    public function trashItem(array $input): array
    {
        $expiresAt = null;
        if (isset($input['ttlMs']) && $input['ttlMs'] > 0) {
            $ttlMs = min($input['ttlMs'], self::MAX_TTL_MS);
            $targetMs = (int) floor(microtime(true) * 1000) + $ttlMs;
            $expiresAt = self::formatMs($targetMs);
        }

        $result = $this->database->getStore()->create(self::TABLE, [
            'resourceType' => $input['resourceType'],
            'resourceId' => $input['resourceId'],
            'userId' => $input['userId'] ?? null,
            'snapshot' => json_encode($input['snapshot'], JSON_THROW_ON_ERROR),
            'reason' => $input['reason'] ?? null,
            'expiresAt' => $expiresAt,
            'restoredAt' => null,
            'restoredBy' => null,
            'purgedAt' => null,
        ]);
        if (! is_array($result['data'] ?? null)) {
            throw new RuntimeException('Failed to trash item');
        }

        return self::normalizeRow($result['data']);
    }

    /** @return array<string,mixed>|null */
    public function getActiveTrashedItem(string $resourceType, string $resourceId): ?array
    {
        $row = $this->database->getStore()->findOne(self::TABLE, [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
            ...self::activeOnlyWhere(),
        ]);

        return $row !== null ? self::normalizeRow($row) : null;
    }

    /** @return array<string,mixed>|null */
    public function getTrashedItemById(string $trashId): ?array
    {
        $row = $this->database->getStore()->findById(self::TABLE, $trashId);

        return $row !== null ? self::normalizeRow($row) : null;
    }

    /**
     * @param  array{resourceType?:?string,userId?:?string,includeInactive?:bool,limit?:int,offset?:int}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function listTrashedItems(array $options = []): array
    {
        $limit = $options['limit'] ?? 20;
        $offset = $options['offset'] ?? 0;

        $where = [];
        if (isset($options['resourceType']) && $options['resourceType'] !== '') {
            $where[] = ['field' => 'resourceType', 'operator' => '=', 'value' => $options['resourceType']];
        }
        if (isset($options['userId']) && $options['userId'] !== '') {
            $where[] = ['field' => 'userId', 'operator' => '=', 'value' => $options['userId']];
        }
        if (! ($options['includeInactive'] ?? false)) {
            $where = [...$where, ...self::activeOnlyWhere()];
        }

        $store = $this->database->getStore();
        $rows = $store->findMany(self::TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'trashedAt', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::TABLE, $where);

        return [
            'data' => array_map(self::normalizeRow(...), $rows),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    /** @param array{resourceType?:?string,userId?:?string,includeInactive?:bool} $options */
    public function countTrashedItems(array $options = []): int
    {
        $where = [];
        if (isset($options['resourceType']) && $options['resourceType'] !== '') {
            $where[] = ['field' => 'resourceType', 'operator' => '=', 'value' => $options['resourceType']];
        }
        if (isset($options['userId']) && $options['userId'] !== '') {
            $where[] = ['field' => 'userId', 'operator' => '=', 'value' => $options['userId']];
        }
        if (! ($options['includeInactive'] ?? false)) {
            $where = [...$where, ...self::activeOnlyWhere()];
        }

        return $this->database->getStore()->count(self::TABLE, $where);
    }

    /**
     * Restore a trashed item: run callback first, then stamp `restoredAt`/`restoredBy`.
     *
     * @param  callable(mixed,array<string,mixed>):void  $callback
     * @return array{trashedItem:array<string,mixed>,callbackSucceeded:bool}|null
     */
    public function restoreFromTrash(string $trashId, ?string $userId, callable $callback): ?array
    {
        $target = $this->getTrashedItemById($trashId);
        if ($target === null || $target['restoredAt'] !== null || $target['purgedAt'] !== null) {
            return null;
        }

        $callback($target['snapshot'], $target);

        $result = $this->database->getStore()->updateById(self::TABLE, $trashId, [
            'restoredAt' => self::isoNow(),
            'restoredBy' => $userId,
        ]);
        if (! is_array($result['data'] ?? null)) {
            throw new RuntimeException('Failed to update trash row after restore');
        }

        return [
            'trashedItem' => self::normalizeRow($result['data']),
            'callbackSucceeded' => true,
        ];
    }

    /**
     * Soft-purge a trash row by stamping `purgedAt` (retains audit record).
     *
     * @return array<string,mixed>|null
     */
    public function purgeItem(string $trashId): ?array
    {
        $target = $this->getTrashedItemById($trashId);
        if ($target === null || $target['purgedAt'] !== null) {
            return null;
        }
        $result = $this->database->getStore()->updateById(self::TABLE, $trashId, [
            'purgedAt' => self::isoNow(),
        ]);

        return is_array($result['data'] ?? null) ? self::normalizeRow($result['data']) : null;
    }

    public function purgeItemHard(string $trashId): bool
    {
        $result = $this->database->getStore()->deleteById(self::TABLE, $trashId);

        return $result['affected'] > 0;
    }

    public function purgeExpired(DateTimeInterface|string|null $now = null): int
    {
        $nowIso = $now === null
            ? self::isoNow()
            : ($now instanceof DateTimeInterface
                ? DateTimeImmutable::createFromInterface($now)->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z')
                : (new DateTimeImmutable($now))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z'));

        $result = $this->database->getStore()->updateMany(
            self::TABLE,
            [
                ['field' => 'expiresAt', 'operator' => '<=', 'value' => $nowIso],
                ...self::activeOnlyWhere(),
            ],
            ['purgedAt' => $nowIso],
        );

        return $result['affected'];
    }

    public function deleteTrashForResource(string $resourceType, string $resourceId): int
    {
        $result = $this->database->getStore()->deleteMany(self::TABLE, [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
        ]);

        return $result['affected'];
    }

    /**
     * Dispatch an HTTP request against the trash routes.
     * Pass `$trashAdmin = true` to mirror composing the opt-in `trashAdmin`
     * middleware (widens authenticated admins to all users' rows).
     *
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function handle(
        string $method,
        string $path,
        array $body = [],
        array $query = [],
        ?array $session = null,
        bool $trashAdmin = false,
    ): array {
        $upper = strtoupper($method);
        $cleanPath = '/'.trim($path, '/');
        $isAdmin = $trashAdmin && self::isTrashAdmin($session);

        if ($cleanPath === '/trash' && $upper === 'GET') {
            return $this->handleList($query, $session, $isAdmin);
        }
        if ($cleanPath === '/trash/count' && $upper === 'GET') {
            return $this->handleCount($query, $session, $isAdmin);
        }
        if (preg_match('#^/trash/([^/]+)/restore$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handleRestore($m[1], $session, $isAdmin);
        }
        if (preg_match('#^/trash/([^/]+)/purge$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handlePurge($m[1], $session, $isAdmin);
        }
        if (preg_match('#^/trash/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleRead($m[1], $session, $isAdmin);
        }
        if (preg_match('#^/([^/]+)/([^/]+)/trash$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handleTrash($m[1], $m[2], $body, $session);
        }

        return $this->error(404, 'trash.error.notFound', 'Trashed item not found');
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleTrash(string $resourceType, string $resourceId, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        if (! array_key_exists('snapshot', $body)) {
            return ['status' => 400, 'body' => ['error' => 'snapshot: Required', 'errorKey' => 'trash.error.validationFailed']];
        }
        $reason = null;
        if (array_key_exists('reason', $body) && $body['reason'] !== null) {
            if (! is_string($body['reason']) || mb_strlen($body['reason']) > 2000) {
                return ['status' => 400, 'body' => ['error' => 'reason: Expected string (<=2000)', 'errorKey' => 'trash.error.validationFailed']];
            }
            $reason = $body['reason'];
        }
        $ttlMs = null;
        if (array_key_exists('ttlMs', $body) && $body['ttlMs'] !== null) {
            if (! is_int($body['ttlMs']) || $body['ttlMs'] <= 0 || $body['ttlMs'] > self::MAX_TTL_MS) {
                return ['status' => 400, 'body' => ['error' => 'ttlMs: Expected positive integer', 'errorKey' => 'trash.error.validationFailed']];
            }
            $ttlMs = $body['ttlMs'];
        }

        try {
            $item = $this->trashItem([
                'resourceType' => $resourceType,
                'resourceId' => $resourceId,
                'userId' => $userId,
                'snapshot' => $body['snapshot'],
                'reason' => $reason,
                'ttlMs' => $ttlMs,
            ]);

            return ['status' => 201, 'body' => $item];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to trash item', [
                'resourceType' => $resourceType,
                'resourceId' => $resourceId,
                'userId' => $userId,
                'error' => $error,
            ]);

            return $this->error(500, 'trash.error.trashFailed', 'Failed to trash item');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleList(array $query, ?array $session, bool $isAdmin): array
    {
        $sessionUserId = self::sessionUserId($session);
        if ($sessionUserId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $requestedUserId = isset($query['userId']) && is_string($query['userId']) ? $query['userId'] : null;
        $userId = $isAdmin ? $requestedUserId : $sessionUserId;

        $rawLimit = $query['limit'] ?? null;
        $parsedLimit = is_numeric($rawLimit) ? (int) $rawLimit : 0;
        $limit = min(self::MAX_LIST_LIMIT, max(1, $parsedLimit > 0 ? $parsedLimit : 20));
        $rawOffset = $query['offset'] ?? null;
        $offset = is_numeric($rawOffset) ? (int) $rawOffset : 0;
        $resourceType = isset($query['resourceType']) && is_string($query['resourceType']) ? $query['resourceType'] : null;
        $includeInactive = ($query['includeInactive'] ?? null) === 'true' || ($query['includeInactive'] ?? null) === '1' || ($query['includeInactive'] ?? null) === true;

        try {
            return [
                'status' => 200,
                'body' => $this->listTrashedItems([
                    'resourceType' => $resourceType,
                    'userId' => $userId,
                    'includeInactive' => $includeInactive,
                    'limit' => $limit,
                    'offset' => $offset,
                ]),
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list trashed items', ['error' => $error]);

            return $this->error(500, 'trash.error.listFailed', 'Failed to list trashed items');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCount(array $query, ?array $session, bool $isAdmin): array
    {
        $sessionUserId = self::sessionUserId($session);
        if ($sessionUserId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $requestedUserId = isset($query['userId']) && is_string($query['userId']) ? $query['userId'] : null;
        $userId = $isAdmin ? $requestedUserId : $sessionUserId;
        $resourceType = isset($query['resourceType']) && is_string($query['resourceType']) ? $query['resourceType'] : null;
        $includeInactive = ($query['includeInactive'] ?? null) === 'true' || ($query['includeInactive'] ?? null) === '1' || ($query['includeInactive'] ?? null) === true;

        try {
            $total = $this->countTrashedItems([
                'resourceType' => $resourceType,
                'userId' => $userId,
                'includeInactive' => $includeInactive,
            ]);

            return ['status' => 200, 'body' => ['total' => $total]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to count trashed items', ['error' => $error]);

            return $this->error(500, 'trash.error.countFailed', 'Failed to count trashed items');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleRead(string $trashId, ?array $session, bool $isAdmin): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $item = $this->getTrashedItemById($trashId);
            if ($item === null || (! $isAdmin && $item['userId'] !== $userId)) {
                return $this->error(404, 'trash.error.notFound', 'Trashed item not found');
            }

            return ['status' => 200, 'body' => $item];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read trashed item', ['trashId' => $trashId, 'error' => $error]);

            return $this->error(500, 'trash.error.readFailed', 'Failed to read trashed item');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleRestore(string $trashId, ?array $session, bool $isAdmin): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $target = $this->getTrashedItemById($trashId);
        if ($target === null || (! $isAdmin && $target['userId'] !== $userId)) {
            return $this->error(404, 'trash.error.notFound', 'Trashed item not found');
        }
        if ($target['restoredAt'] !== null || $target['purgedAt'] !== null) {
            return $this->error(409, 'trash.error.alreadyResolved', 'Trashed item has already been restored or purged');
        }

        $callback = $this->getRestoreCallback((string) $target['resourceType']);
        if ($callback === null) {
            return $this->error(501, 'trash.error.noRestoreHandler', 'No restore handler is registered for this resource type');
        }

        try {
            $result = $this->restoreFromTrash($trashId, $userId, $callback);
            if ($result === null) {
                return $this->error(404, 'trash.error.notFound', 'Trashed item not found');
            }

            return ['status' => 200, 'body' => $result['trashedItem']];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to restore trashed item', [
                'trashId' => $trashId,
                'userId' => $userId,
                'error' => $error,
            ]);

            return $this->error(500, 'trash.error.restoreFailed', 'Failed to restore trashed item');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handlePurge(string $trashId, ?array $session, bool $isAdmin): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $target = $this->getTrashedItemById($trashId);
            if ($target === null || (! $isAdmin && $target['userId'] !== $userId)) {
                return $this->error(404, 'trash.error.notFound', 'Trashed item not found');
            }

            $purged = $this->purgeItem($trashId);
            if ($purged === null) {
                return $this->error(404, 'trash.error.notFound', 'Trashed item not found');
            }

            return ['status' => 200, 'body' => $purged];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to purge trashed item', [
                'trashId' => $trashId,
                'userId' => $userId,
                'error' => $error,
            ]);

            return $this->error(500, 'trash.error.purgeFailed', 'Failed to purge trashed item');
        }
    }

    /** @return list<array{field:string,operator:string}> */
    private static function activeOnlyWhere(): array
    {
        return [
            ['field' => 'restoredAt', 'operator' => 'is_null'],
            ['field' => 'purgedAt', 'operator' => 'is_null'],
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeRow(array $row): array
    {
        $snapshot = $row['snapshot'] ?? null;
        if (is_string($snapshot)) {
            $decoded = json_decode($snapshot, true);
            if (json_last_error() === JSON_ERROR_NONE) {
                $snapshot = $decoded;
            }
        }

        return [
            'id' => (string) $row['id'],
            'resourceType' => (string) $row['resourceType'],
            'resourceId' => (string) $row['resourceId'],
            'userId' => isset($row['userId']) ? (string) $row['userId'] : null,
            'snapshot' => $snapshot,
            'reason' => isset($row['reason']) ? (string) $row['reason'] : null,
            'trashedAt' => (string) $row['trashedAt'],
            'expiresAt' => isset($row['expiresAt']) ? (string) $row['expiresAt'] : null,
            'restoredAt' => isset($row['restoredAt']) ? (string) $row['restoredAt'] : null,
            'restoredBy' => isset($row['restoredBy']) ? (string) $row['restoredBy'] : null,
            'purgedAt' => isset($row['purgedAt']) ? (string) $row['purgedAt'] : null,
        ];
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function error(int $status, string $key, string $default): array
    {
        return [
            'status' => $status,
            'body' => [
                'error' => $this->i18n->t($key, null, ['defaultValue' => $default]),
                'errorKey' => $key,
            ],
        ];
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

    private static function formatMs(int $ms): string
    {
        $sec = intdiv($ms, 1000);
        $rem = $ms % 1000;
        if ($rem < 0) {
            $sec--;
            $rem += 1000;
        }
        $dt = (new DateTimeImmutable('@'.$sec))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').sprintf('.%03dZ', $rem);
    }
}
