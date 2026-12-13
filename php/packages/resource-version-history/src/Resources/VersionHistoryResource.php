<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use RuntimeException;
use Throwable;

/**
 * Append-only polymorphic version history resource with full snapshots,
 * shallow per-field diffs, non-destructive restore, and fail-closed parent
 * ownership resolvers (`@molecule/api-resource-version-history`).
 */
final class VersionHistoryResource
{
    public const string TABLE = 'versions';

    public const string PERMISSION_ACTION = 'manage';

    public const string PERMISSION_RESOURCE = 'versionHistory';

    public const string ADMIN_PERMISSION = 'versionHistory:manage';

    private const int MAX_LIST_LIMIT = 500;

    private Database $database;

    private I18n $i18n;

    /** @var array<string,Closure(array{resourceType:string,resourceId:string,userId:string}):bool> */
    private array $ownershipResolvers = [];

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
            CREATE TABLE IF NOT EXISTS "versions" (
              "id" {$uuid},
              "resourceType" VARCHAR(255) NOT NULL,
              "resourceId" VARCHAR(255) NOT NULL,
              "version" INTEGER NOT NULL CHECK ("version" >= 1),
              "userId" TEXT,
              "snapshot" {$json} NOT NULL,
              "changes" {$json},
              "reason" TEXT,
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              CONSTRAINT "uq_versions_resource_version" UNIQUE ("resourceType", "resourceId", "version")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_versions_created" ON "versions" ("createdAt")',
            'CREATE INDEX IF NOT EXISTS "idx_versions_user" ON "versions" ("userId")',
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

    /** @param callable(array{resourceType:string,resourceId:string,userId:string}):bool $resolver */
    public function registerOwnershipResolver(string $resourceType, callable $resolver): void
    {
        $this->ownershipResolvers[$resourceType] = Closure::fromCallable($resolver);
    }

    /** @return (Closure(array{resourceType:string,resourceId:string,userId:string}):bool)|null */
    public function getOwnershipResolver(string $resourceType): ?Closure
    {
        return $this->ownershipResolvers[$resourceType] ?? null;
    }

    public function unregisterOwnershipResolver(string $resourceType): bool
    {
        if (! isset($this->ownershipResolvers[$resourceType])) {
            return false;
        }
        unset($this->ownershipResolvers[$resourceType]);

        return true;
    }

    public function clearOwnershipResolvers(): void
    {
        $this->ownershipResolvers = [];
    }

    /** @param array<string,mixed>|null $session */
    public static function isVersionHistoryAdmin(?array $session): bool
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
     * @param  array<string,mixed>|null  $session
     * @param  array{resourceType:string,resourceId:string,userId:string}  $context
     */
    public function isVersionAuthorized(?array $session, array $context, bool $adminBypass = false): bool
    {
        if ($adminBypass && self::isVersionHistoryAdmin($session)) {
            return true;
        }
        $resolver = $this->getOwnershipResolver($context['resourceType']);
        if ($resolver === null) {
            return false;
        }

        return $resolver($context);
    }

    public static function jsonEqual(mixed $a, mixed $b): bool
    {
        if ($a === $b) {
            return true;
        }
        if ((is_int($a) || is_float($a)) && (is_int($b) || is_float($b))) {
            return (float) $a === (float) $b;
        }
        if (! is_array($a) || ! is_array($b)) {
            return false;
        }
        $aList = array_is_list($a);
        $bList = array_is_list($b);
        if ($aList !== $bList) {
            return false;
        }
        if (count($a) !== count($b)) {
            return false;
        }
        if ($aList) {
            foreach ($a as $i => $v) {
                if (! self::jsonEqual($v, $b[$i])) {
                    return false;
                }
            }

            return true;
        }
        foreach ($a as $k => $v) {
            if (! array_key_exists($k, $b) || ! self::jsonEqual($v, $b[$k])) {
                return false;
            }
        }

        return true;
    }

    /**
     * Compute a shallow per-field diff between two JSON snapshots.
     *
     * @return array<string,array<string,mixed>>
     */
    public static function diffSnapshots(mixed $before, mixed $after): array
    {
        $changes = [];

        if ($before === null) {
            if (self::isPlainObject($after)) {
                /** @var array<string,mixed> $afterObj */
                $afterObj = $after;
                foreach ($afterObj as $key => $value) {
                    $changes[$key] = ['after' => $value];
                }
            } else {
                $changes['$value'] = ['after' => $after];
            }

            return $changes;
        }

        if (! self::isPlainObject($before) || ! self::isPlainObject($after)) {
            if (! self::jsonEqual($before, $after)) {
                $changes['$value'] = ['before' => $before, 'after' => $after];
            }

            return $changes;
        }

        /** @var array<string,mixed> $beforeObj */
        $beforeObj = $before;
        /** @var array<string,mixed> $afterObj */
        $afterObj = $after;
        $keys = array_values(array_unique(array_merge(array_keys($beforeObj), array_keys($afterObj))));

        foreach ($keys as $key) {
            $hasBefore = array_key_exists($key, $beforeObj);
            $hasAfter = array_key_exists($key, $afterObj);
            $beforeVal = $hasBefore ? $beforeObj[$key] : null;
            $afterVal = $hasAfter ? $afterObj[$key] : null;
            if ($hasBefore && $hasAfter && self::jsonEqual($beforeVal, $afterVal)) {
                continue;
            }
            $entry = [];
            if ($hasBefore) {
                $entry['before'] = $beforeVal;
            }
            if ($hasAfter) {
                $entry['after'] = $afterVal;
            }
            $changes[(string) $key] = $entry;
        }

        return $changes;
    }

    /**
     * @param  array{resourceType:string,resourceId:string,snapshot:mixed,userId?:?string,reason?:?string}  $input
     * @return array<string,mixed>
     */
    public function createVersion(array $input): array
    {
        $previous = $this->getLatestVersion($input['resourceType'], $input['resourceId']);
        $nextVersion = $previous !== null ? ((int) $previous['version']) + 1 : 1;
        $previousSnapshot = $previous !== null ? $previous['snapshot'] : null;
        $changes = $previous !== null ? self::diffSnapshots($previousSnapshot, $input['snapshot']) : null;

        $result = $this->database->getStore()->create(self::TABLE, [
            'resourceType' => $input['resourceType'],
            'resourceId' => $input['resourceId'],
            'version' => $nextVersion,
            'userId' => $input['userId'] ?? null,
            'snapshot' => json_encode($input['snapshot'], JSON_THROW_ON_ERROR),
            'changes' => $changes !== null
                ? json_encode($changes === [] ? (object) [] : $changes, JSON_THROW_ON_ERROR)
                : null,
            'reason' => $input['reason'] ?? null,
        ]);
        if (! is_array($result['data'] ?? null)) {
            throw new RuntimeException('Failed to create version');
        }

        return self::normalizeVersion($result['data']);
    }

    /** @return array<string,mixed>|null */
    public function getLatestVersion(string $resourceType, string $resourceId): ?array
    {
        $rows = $this->database->getStore()->findMany(self::TABLE, [
            'where' => [
                ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
                ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
            ],
            'orderBy' => [['field' => 'version', 'direction' => 'desc']],
            'limit' => 1,
        ]);

        return isset($rows[0]) ? self::normalizeVersion($rows[0]) : null;
    }

    /**
     * @param  array{limit?:int,offset?:int}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function getVersionsForResource(string $resourceType, string $resourceId, array $options = []): array
    {
        $limit = $options['limit'] ?? 20;
        $offset = $options['offset'] ?? 0;
        $where = [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
        ];

        $store = $this->database->getStore();
        $rows = $store->findMany(self::TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'version', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::TABLE, $where);

        return [
            'data' => array_map(self::normalizeVersion(...), $rows),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    /** @return array<string,mixed>|null */
    public function getVersionById(string $versionId): ?array
    {
        $row = $this->database->getStore()->findById(self::TABLE, $versionId);

        return $row !== null ? self::normalizeVersion($row) : null;
    }

    /** @return array<string,mixed>|null */
    public function getVersionByNumber(string $resourceType, string $resourceId, int $version): ?array
    {
        $row = $this->database->getStore()->findOne(self::TABLE, [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
            ['field' => 'version', 'operator' => '=', 'value' => $version],
        ]);

        return $row !== null ? self::normalizeVersion($row) : null;
    }

    /** @return array{from:array<string,mixed>,to:array<string,mixed>,changes:array<string,array<string,mixed>>}|null */
    public function diffVersions(string $fromVersionId, string $toVersionId): ?array
    {
        $a = $this->getVersionById($fromVersionId);
        $b = $this->getVersionById($toVersionId);
        if ($a === null || $b === null) {
            return null;
        }
        if ($a['resourceType'] !== $b['resourceType'] || $a['resourceId'] !== $b['resourceId']) {
            return null;
        }
        [$from, $to] = ((int) $a['version']) <= ((int) $b['version']) ? [$a, $b] : [$b, $a];

        return [
            'from' => $from,
            'to' => $to,
            'changes' => self::diffSnapshots($from['snapshot'], $to['snapshot']),
        ];
    }

    /** @return array<string,mixed>|null */
    public function restoreVersion(string $versionId, ?string $userId, ?string $reason = null): ?array
    {
        $target = $this->getVersionById($versionId);
        if ($target === null) {
            return null;
        }

        return $this->createVersion([
            'resourceType' => (string) $target['resourceType'],
            'resourceId' => (string) $target['resourceId'],
            'snapshot' => $target['snapshot'],
            'userId' => $userId,
            'reason' => $reason ?? "Restored from version {$target['version']}",
        ]);
    }

    public function deleteVersionsForResource(string $resourceType, string $resourceId): int
    {
        $result = $this->database->getStore()->deleteMany(self::TABLE, [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
        ]);

        return $result['affected'];
    }

    public function getVersionCount(string $resourceType, string $resourceId): int
    {
        return $this->database->getStore()->count(self::TABLE, [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
        ]);
    }

    /**
     * Dispatch an HTTP request against the version-history routes.
     *
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function handle(
        string $method,
        string $path,
        array $body = [],
        array $query = [],
        ?array $session = null,
        bool $adminBypass = false,
    ): array {
        $upper = strtoupper($method);
        $cleanPath = '/'.trim($path, '/');

        if (preg_match('#^/versions/([^/]+)/diff/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleDiff($m[1], $m[2], $session, $adminBypass);
        }
        if (preg_match('#^/versions/([^/]+)/restore$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handleRestore($m[1], $body, $session, $adminBypass);
        }
        if (preg_match('#^/versions/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleRead($m[1], $session, $adminBypass);
        }
        if (preg_match('#^/([^/]+)/([^/]+)/versions/count$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleCount($m[1], $m[2], $session, $adminBypass);
        }
        if (preg_match('#^/([^/]+)/([^/]+)/versions/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleReadByNumber($m[1], $m[2], $m[3], $session, $adminBypass);
        }
        if (preg_match('#^/([^/]+)/([^/]+)/versions$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'POST' => $this->handleCreate($m[1], $m[2], $body, $session, $adminBypass),
                'GET' => $this->handleList($m[1], $m[2], $query, $session, $adminBypass),
                default => $this->error(404, 'versionHistory.error.notFound', 'Version not found'),
            };
        }

        return $this->error(404, 'versionHistory.error.notFound', 'Version not found');
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreate(string $resourceType, string $resourceId, array $body, ?array $session, bool $adminBypass): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->isVersionAuthorized($session, ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'userId' => $userId], $adminBypass)) {
            return $this->error(404, 'versionHistory.error.notFound', 'Version not found');
        }
        if (! array_key_exists('snapshot', $body)) {
            return ['status' => 400, 'body' => ['error' => 'snapshot: Required', 'errorKey' => 'versionHistory.error.validationFailed']];
        }
        $reason = $body['reason'] ?? null;
        if ($reason !== null && (! is_string($reason) || mb_strlen($reason) > 2000)) {
            return ['status' => 400, 'body' => ['error' => 'reason: Expected string (<=2000)', 'errorKey' => 'versionHistory.error.validationFailed']];
        }

        try {
            return [
                'status' => 201,
                'body' => $this->createVersion([
                    'resourceType' => $resourceType,
                    'resourceId' => $resourceId,
                    'userId' => $userId,
                    'snapshot' => $body['snapshot'],
                    'reason' => $reason,
                ]),
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create version', ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'error' => $error]);

            return $this->error(500, 'versionHistory.error.createFailed', 'Failed to create version');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleList(string $resourceType, string $resourceId, array $query, ?array $session, bool $adminBypass): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->isVersionAuthorized($session, ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'userId' => $userId], $adminBypass)) {
            return $this->error(404, 'versionHistory.error.notFound', 'Version not found');
        }

        $rawLimit = isset($query['limit']) && is_scalar($query['limit']) ? (int) $query['limit'] : 0;
        $limit = min(self::MAX_LIST_LIMIT, max(1, $rawLimit !== 0 ? $rawLimit : 20));
        $offset = isset($query['offset']) && is_scalar($query['offset']) ? max(0, (int) $query['offset']) : 0;

        try {
            return ['status' => 200, 'body' => $this->getVersionsForResource($resourceType, $resourceId, ['limit' => $limit, 'offset' => $offset])];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list versions', ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'error' => $error]);

            return $this->error(500, 'versionHistory.error.listFailed', 'Failed to list versions');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCount(string $resourceType, string $resourceId, ?array $session, bool $adminBypass): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->isVersionAuthorized($session, ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'userId' => $userId], $adminBypass)) {
            return $this->error(404, 'versionHistory.error.notFound', 'Version not found');
        }

        try {
            return ['status' => 200, 'body' => ['total' => $this->getVersionCount($resourceType, $resourceId)]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to count versions', ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'error' => $error]);

            return $this->error(500, 'versionHistory.error.countFailed', 'Failed to count versions');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleReadByNumber(string $resourceType, string $resourceId, string $versionParam, ?array $session, bool $adminBypass): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->isVersionAuthorized($session, ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'userId' => $userId], $adminBypass)) {
            return $this->error(404, 'versionHistory.error.notFound', 'Version not found');
        }

        if (preg_match('/^\d+$/', $versionParam) !== 1 || (int) $versionParam < 1) {
            return $this->error(400, 'versionHistory.error.invalidVersion', 'Version number must be a positive integer');
        }
        $versionNumber = (int) $versionParam;

        try {
            $result = $this->getVersionByNumber($resourceType, $resourceId, $versionNumber);
            if ($result === null) {
                return $this->error(404, 'versionHistory.error.notFound', 'Version not found');
            }

            return ['status' => 200, 'body' => $result];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read version by number', ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'versionNumber' => $versionNumber, 'error' => $error]);

            return $this->error(500, 'versionHistory.error.readFailed', 'Failed to read version');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleRead(string $versionId, ?array $session, bool $adminBypass): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $version = $this->getVersionById($versionId);
            if (
                $version === null
                || ! $this->isVersionAuthorized($session, [
                    'resourceType' => (string) $version['resourceType'],
                    'resourceId' => (string) $version['resourceId'],
                    'userId' => $userId,
                ], $adminBypass)
            ) {
                return $this->error(404, 'versionHistory.error.notFound', 'Version not found');
            }

            return ['status' => 200, 'body' => $version];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read version', ['versionId' => $versionId, 'error' => $error]);

            return $this->error(500, 'versionHistory.error.readFailed', 'Failed to read version');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleRestore(string $versionId, array $body, ?array $session, bool $adminBypass): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $reason = $body['reason'] ?? null;
        if ($reason !== null && (! is_string($reason) || mb_strlen($reason) > 2000)) {
            return ['status' => 400, 'body' => ['error' => 'reason: Expected string (<=2000)', 'errorKey' => 'versionHistory.error.validationFailed']];
        }

        $target = $this->getVersionById($versionId);
        if (
            $target === null
            || ! $this->isVersionAuthorized($session, [
                'resourceType' => (string) $target['resourceType'],
                'resourceId' => (string) $target['resourceId'],
                'userId' => $userId,
            ], $adminBypass)
        ) {
            return $this->error(404, 'versionHistory.error.notFound', 'Version not found');
        }

        try {
            $restored = $this->restoreVersion($versionId, $userId, $reason);
            if ($restored === null) {
                return $this->error(404, 'versionHistory.error.notFound', 'Version not found');
            }

            return ['status' => 201, 'body' => $restored];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to restore version', ['versionId' => $versionId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'versionHistory.error.restoreFailed', 'Failed to restore version');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleDiff(string $fromVersionId, string $toVersionId, ?array $session, bool $adminBypass): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $result = $this->diffVersions($fromVersionId, $toVersionId);
            if (
                $result === null
                || ! $this->isVersionAuthorized($session, [
                    'resourceType' => (string) $result['from']['resourceType'],
                    'resourceId' => (string) $result['from']['resourceId'],
                    'userId' => $userId,
                ], $adminBypass)
            ) {
                return $this->error(
                    404,
                    'versionHistory.error.diffNotFound',
                    'One or both versions not found, or they belong to different resources',
                );
            }

            return ['status' => 200, 'body' => $result];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to diff versions', ['fromVersionId' => $fromVersionId, 'toVersionId' => $toVersionId, 'error' => $error]);

            return $this->error(500, 'versionHistory.error.diffFailed', 'Failed to diff versions');
        }
    }

    private static function isPlainObject(mixed $value): bool
    {
        return is_array($value) && ($value === [] || ! array_is_list($value));
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeVersion(array $row): array
    {
        $snapshot = $row['snapshot'] ?? null;
        if (is_string($snapshot)) {
            try {
                $snapshot = json_decode($snapshot, true, flags: JSON_THROW_ON_ERROR);
            } catch (Throwable) {
                // Keep raw string if not JSON
            }
        }
        $changes = $row['changes'] ?? null;
        if (is_string($changes)) {
            try {
                $changes = json_decode($changes, true, flags: JSON_THROW_ON_ERROR);
            } catch (Throwable) {
                $changes = null;
            }
        }

        return [
            'id' => (string) $row['id'],
            'resourceType' => (string) $row['resourceType'],
            'resourceId' => (string) $row['resourceId'],
            'version' => (int) $row['version'],
            'userId' => isset($row['userId']) ? (string) $row['userId'] : null,
            'snapshot' => $snapshot,
            'changes' => is_array($changes) ? $changes : null,
            'reason' => isset($row['reason']) ? (string) $row['reason'] : null,
            'createdAt' => (string) $row['createdAt'],
        ];
    }

    /** @param array<string,mixed>|null $session */
    private static function sessionUserId(?array $session): ?string
    {
        $id = $session['userId'] ?? null;

        return is_string($id) && $id !== '' ? $id : null;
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
