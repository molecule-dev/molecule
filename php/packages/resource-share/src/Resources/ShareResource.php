<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use RuntimeException;
use Throwable;

/**
 * Generic ACL & public share-link resource with role hierarchy
 * (viewer < commenter < editor < owner), expiry enforcement, and default-deny
 * resource-ownership authorization (`@molecule/api-resource-share`).
 */
final class ShareResource
{
    public const string SHARES_TABLE = 'resource-shares';

    public const string LINKS_TABLE = 'resource-share-links';

    /** @var list<string> */
    public const array SHARE_ROLES = ['viewer', 'commenter', 'editor', 'owner'];

    /** @var list<string> */
    public const array PRINCIPAL_TYPES = ['user', 'team', 'public'];

    /** @var array<string,int> */
    private const array ROLE_RANK = [
        'viewer' => 0,
        'commenter' => 1,
        'editor' => 2,
        'owner' => 3,
    ];

    private const int MAX_LIST_LIMIT = 500;

    private Database $database;

    private I18n $i18n;

    /** @var (Closure(string,string,string):bool)|null */
    private ?Closure $adminAuthorizer = null;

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

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "resource-shares" (
              "id" {$uuid},
              "resourceType" VARCHAR(255) NOT NULL,
              "resourceId" VARCHAR(255) NOT NULL,
              "principalType" VARCHAR(32) NOT NULL CHECK ("principalType" IN ('user', 'team', 'public')),
              "principalId" VARCHAR(255) NOT NULL,
              "role" VARCHAR(32) NOT NULL CHECK ("role" IN ('viewer', 'commenter', 'editor', 'owner')),
              "grantedBy" TEXT,
              "expiresAt" {$ts},
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now},
              UNIQUE ("resourceType", "resourceId", "principalType", "principalId")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_resource_shares_principal" ON "resource-shares" ("principalType", "principalId")',
            'CREATE INDEX IF NOT EXISTS "idx_resource_shares_expiry" ON "resource-shares" ("expiresAt")',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "resource-share-links" (
              "id" {$uuid},
              "resourceType" VARCHAR(255) NOT NULL,
              "resourceId" VARCHAR(255) NOT NULL,
              "slug" VARCHAR(64) NOT NULL UNIQUE,
              "role" VARCHAR(32) NOT NULL CHECK ("role" IN ('viewer', 'commenter', 'editor', 'owner')),
              "createdBy" TEXT,
              "expiresAt" {$ts},
              "revokedAt" {$ts},
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_resource_share_links_resource" ON "resource-share-links" ("resourceType", "resourceId")',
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

    /** @param (callable(string,string,string):bool)|null $authorizer */
    public function setAdminAuthorizer(?callable $authorizer): void
    {
        $this->adminAuthorizer = $authorizer !== null ? Closure::fromCallable($authorizer) : null;
    }

    /** @return (Closure(string,string,string):bool)|null */
    public function getAdminAuthorizer(): ?Closure
    {
        return $this->adminAuthorizer;
    }

    public function canAdministerResource(string $resourceType, string $resourceId, string $userId): bool
    {
        if ($this->adminAuthorizer === null) {
            return false;
        }

        return ($this->adminAuthorizer)($resourceType, $resourceId, $userId);
    }

    public static function compareRoles(string $a, string $b): int
    {
        return (self::ROLE_RANK[$a] ?? -1) - (self::ROLE_RANK[$b] ?? -1);
    }

    public static function roleSatisfies(string $role, string $required): bool
    {
        return (self::ROLE_RANK[$role] ?? -1) >= (self::ROLE_RANK[$required] ?? PHP_INT_MAX);
    }

    public static function isExpired(?string $timestamp, ?int $nowMs = null): bool
    {
        if ($timestamp === null || $timestamp === '') {
            return false;
        }
        $now = $nowMs ?? (int) floor(microtime(true) * 1000);
        try {
            $dt = new DateTimeImmutable($timestamp);
            $tsMs = ((int) $dt->format('U')) * 1000 + (int) $dt->format('v');

            return $tsMs <= $now;
        } catch (Throwable) {
            return true;
        }
    }

    public static function generateSlug(): string
    {
        return bin2hex(random_bytes(16));
    }

    /**
     * @param  array{resourceType:string,resourceId:string,principalType:string,principalId:string,role:string,expiresAt?:?string,grantedBy?:?string}  $input
     * @return array<string,mixed>
     */
    public function grantShare(array $input): array
    {
        $identity = [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $input['resourceType']],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $input['resourceId']],
            ['field' => 'principalType', 'operator' => '=', 'value' => $input['principalType']],
            ['field' => 'principalId', 'operator' => '=', 'value' => $input['principalId']],
        ];
        $changes = [
            'role' => $input['role'],
            'expiresAt' => $input['expiresAt'] ?? null,
        ];
        $store = $this->database->getStore();
        $existing = $store->findOne(self::SHARES_TABLE, $identity);
        if ($existing !== null) {
            $updated = $store->updateById(self::SHARES_TABLE, (string) $existing['id'], $changes);
            if (is_array($updated['data'] ?? null)) {
                return self::normalizeShare($updated['data']);
            }
        }

        try {
            $result = $store->create(self::SHARES_TABLE, array_merge([
                'resourceType' => $input['resourceType'],
                'resourceId' => $input['resourceId'],
                'principalType' => $input['principalType'],
                'principalId' => $input['principalId'],
                'grantedBy' => $input['grantedBy'] ?? null,
            ], $changes));
            /** @var array<string,mixed> $row */
            $row = $result['data'];

            return self::normalizeShare($row);
        } catch (Throwable $error) {
            if (! self::isDuplicateGrant($error)) {
                throw $error;
            }
            $concurrent = $store->findOne(self::SHARES_TABLE, $identity);
            if ($concurrent === null) {
                throw $error;
            }
            $updated = $store->updateById(self::SHARES_TABLE, (string) $concurrent['id'], $changes);
            if (! is_array($updated['data'] ?? null)) {
                throw $error;
            }

            return self::normalizeShare($updated['data']);
        }
    }

    /** @return array<string,mixed>|null */
    public function getShareById(string $id): ?array
    {
        $row = $this->database->getStore()->findOne(self::SHARES_TABLE, [
            ['field' => 'id', 'operator' => '=', 'value' => $id],
        ]);

        return $row !== null ? self::normalizeShare($row) : null;
    }

    /**
     * @param  array{role?:string,expiresAt?:?string}  $patch
     * @return array<string,mixed>|null
     */
    public function updateShare(string $id, array $patch): ?array
    {
        $next = [];
        if (array_key_exists('role', $patch)) {
            $next['role'] = $patch['role'];
        }
        if (array_key_exists('expiresAt', $patch)) {
            $next['expiresAt'] = $patch['expiresAt'];
        }
        if ($next === []) {
            return $this->getShareById($id);
        }
        $updated = $this->database->getStore()->updateById(self::SHARES_TABLE, $id, $next);

        return is_array($updated['data'] ?? null) ? self::normalizeShare($updated['data']) : null;
    }

    public function revokeShare(string $resourceType, string $resourceId, string $principalType, string $principalId): void
    {
        $this->database->getStore()->deleteMany(self::SHARES_TABLE, [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
            ['field' => 'principalType', 'operator' => '=', 'value' => $principalType],
            ['field' => 'principalId', 'operator' => '=', 'value' => $principalId],
        ]);
    }

    public function revokeShareById(string $id): void
    {
        $this->database->getStore()->deleteMany(self::SHARES_TABLE, [
            ['field' => 'id', 'operator' => '=', 'value' => $id],
        ]);
    }

    /**
     * @param  array{principalType?:?string,limit?:int,offset?:int}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function listShares(string $resourceType, string $resourceId, array $options = []): array
    {
        $limit = $options['limit'] ?? 50;
        $offset = $options['offset'] ?? 0;

        $where = [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
        ];
        if (isset($options['principalType']) && $options['principalType'] !== '') {
            $where[] = ['field' => 'principalType', 'operator' => '=', 'value' => $options['principalType']];
        }

        $store = $this->database->getStore();
        $rows = $store->findMany(self::SHARES_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::SHARES_TABLE, $where);

        return [
            'data' => array_map(self::normalizeShare(...), $rows),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    /** @return list<array<string,mixed>> */
    public function listSharesForUser(string $userId): array
    {
        $nowMs = (int) floor(microtime(true) * 1000);
        $rows = $this->database->getStore()->findMany(self::SHARES_TABLE, [
            'where' => [
                ['field' => 'principalType', 'operator' => '=', 'value' => 'user'],
                ['field' => 'principalId', 'operator' => '=', 'value' => $userId],
            ],
        ]);
        $active = [];
        foreach ($rows as $row) {
            $norm = self::normalizeShare($row);
            if (! self::isExpired(is_string($norm['expiresAt']) ? $norm['expiresAt'] : null, $nowMs)) {
                $active[] = $norm;
            }
        }

        return $active;
    }

    public function getPrincipalRole(string $resourceType, string $resourceId, string $principalType, string $principalId): ?string
    {
        $row = $this->database->getStore()->findOne(self::SHARES_TABLE, [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
            ['field' => 'principalType', 'operator' => '=', 'value' => $principalType],
            ['field' => 'principalId', 'operator' => '=', 'value' => $principalId],
        ]);
        if ($row === null) {
            return null;
        }
        $expiresAt = isset($row['expiresAt']) ? (string) $row['expiresAt'] : null;
        if (self::isExpired($expiresAt)) {
            return null;
        }

        return (string) $row['role'];
    }

    /** @param list<string> $teamIds */
    public function getEffectiveRole(string $resourceType, string $resourceId, ?string $userId, array $teamIds = []): ?string
    {
        $candidates = [];
        if ($userId !== null && $userId !== '') {
            $userRole = $this->getPrincipalRole($resourceType, $resourceId, 'user', $userId);
            if ($userRole !== null) {
                $candidates[] = $userRole;
            }
        }
        foreach ($teamIds as $teamId) {
            $teamRole = $this->getPrincipalRole($resourceType, $resourceId, 'team', $teamId);
            if ($teamRole !== null) {
                $candidates[] = $teamRole;
            }
        }
        $publicRole = $this->getPrincipalRole($resourceType, $resourceId, 'public', '*');
        if ($publicRole !== null) {
            $candidates[] = $publicRole;
        }

        if ($candidates === []) {
            return null;
        }
        $best = $candidates[0];
        foreach ($candidates as $role) {
            if (self::compareRoles($role, $best) > 0) {
                $best = $role;
            }
        }

        return $best;
    }

    /** @param list<string> $teamIds */
    public function canAccess(string $resourceType, string $resourceId, string $required, ?string $userId, array $teamIds = []): bool
    {
        $role = $this->getEffectiveRole($resourceType, $resourceId, $userId, $teamIds);

        return $role !== null && self::roleSatisfies($role, $required);
    }

    /** @param list<string> $teamIds */
    public function requireRole(string $resourceType, string $resourceId, string $required, ?string $userId, array $teamIds = []): void
    {
        if (! $this->canAccess($resourceType, $resourceId, $required, $userId, $teamIds)) {
            throw new RuntimeException('forbidden');
        }
    }

    /**
     * @param  array{resourceType:string,resourceId:string,role:string,expiresAt?:?string,createdBy?:?string}  $input
     * @return array<string,mixed>
     */
    public function createShareLink(array $input): array
    {
        $result = $this->database->getStore()->create(self::LINKS_TABLE, [
            'resourceType' => $input['resourceType'],
            'resourceId' => $input['resourceId'],
            'slug' => self::generateSlug(),
            'role' => $input['role'],
            'createdBy' => $input['createdBy'] ?? null,
            'expiresAt' => $input['expiresAt'] ?? null,
            'revokedAt' => null,
        ]);
        /** @var array<string,mixed> $row */
        $row = $result['data'];

        return self::normalizeLink($row);
    }

    /** @return array<string,mixed>|null */
    public function getShareLinkById(string $id): ?array
    {
        $row = $this->database->getStore()->findOne(self::LINKS_TABLE, [
            ['field' => 'id', 'operator' => '=', 'value' => $id],
        ]);

        return $row !== null ? self::normalizeLink($row) : null;
    }

    /** @return array<string,mixed>|null */
    public function revokeShareLink(string $id): ?array
    {
        $this->database->getStore()->updateMany(
            self::LINKS_TABLE,
            [
                ['field' => 'id', 'operator' => '=', 'value' => $id],
                ['field' => 'revokedAt', 'operator' => 'is_null'],
            ],
            ['revokedAt' => self::isoNow()],
        );

        return $this->getShareLinkById($id);
    }

    /** @return list<array<string,mixed>> */
    public function listShareLinks(string $resourceType, string $resourceId): array
    {
        $rows = $this->database->getStore()->findMany(self::LINKS_TABLE, [
            'where' => [
                ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
                ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
            ],
            'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
        ]);

        return array_map(self::normalizeLink(...), $rows);
    }

    /** @return array<string,mixed>|null */
    public function resolveShareLink(string $slug): ?array
    {
        $row = $this->database->getStore()->findOne(self::LINKS_TABLE, [
            ['field' => 'slug', 'operator' => '=', 'value' => $slug],
        ]);
        if ($row === null) {
            return null;
        }
        if (! empty($row['revokedAt'])) {
            return null;
        }
        $expiresAt = isset($row['expiresAt']) ? (string) $row['expiresAt'] : null;
        if (self::isExpired($expiresAt)) {
            return null;
        }

        return self::normalizeLink($row);
    }

    /**
     * Dispatch an HTTP request against share & share-link routes.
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

        if ($cleanPath === '/resource-shares' && $upper === 'POST') {
            return $this->handleCreate($body, $session);
        }
        if (preg_match('#^/resource-shares/([^/]+)/([^/]+)/role$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleReadRole($m[1], $m[2], $session);
        }
        if (preg_match('#^/resource-shares/([^/]+)/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleList($m[1], $m[2], $query, $session);
        }
        if (preg_match('#^/resource-shares/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'PATCH' => $this->handleUpdate($m[1], $body, $session),
                'DELETE' => $this->handleDelete($m[1], $session),
                default => $this->error(404, 'share.error.notFound', 'Share not found'),
            };
        }

        if ($cleanPath === '/resource-share-links' && $upper === 'POST') {
            return $this->handleCreateLink($body, $session);
        }
        if (preg_match('#^/resource-share-links/resolve/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleResolveLink($m[1]);
        }
        if (preg_match('#^/resource-share-links/([^/]+)/revoke$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handleRevokeLink($m[1], $session);
        }
        if (preg_match('#^/resource-share-links/([^/]+)/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleListLinks($m[1], $m[2], $session);
        }

        return $this->error(404, 'share.error.notFound', 'Share not found');
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    public function handleCreate(array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $parsed = self::validateGrant($body);
        if ($parsed['errors'] !== []) {
            return ['status' => 400, 'body' => ['error' => implode(', ', $parsed['errors']), 'errorKey' => 'share.error.validationFailed']];
        }

        /** @var array{resourceType:string,resourceId:string,principalType:string,principalId:string,role:string,expiresAt:?string} $data */
        $data = $parsed['data'];
        if (! $this->canAdministerResource($data['resourceType'], $data['resourceId'], $userId)) {
            return $this->error(403, 'share.error.forbidden', 'You are not allowed to manage shares on this resource');
        }

        try {
            $share = $this->grantShare(array_merge($data, ['grantedBy' => $userId]));

            return ['status' => 201, 'headers' => ['Cache-Control' => 'no-store'], 'body' => $share];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to grant share', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'share.error.grantFailed', 'Failed to grant share');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    public function handleUpdate(string $id, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $patch = [];
        if (array_key_exists('role', $body)) {
            if (! is_string($body['role']) || ! in_array($body['role'], self::SHARE_ROLES, true)) {
                return ['status' => 400, 'body' => ['error' => 'role: Invalid role', 'errorKey' => 'share.error.validationFailed']];
            }
            $patch['role'] = $body['role'];
        }
        if (array_key_exists('expiresAt', $body)) {
            if ($body['expiresAt'] !== null && (! is_string($body['expiresAt']) || ! self::isValidIsoDatetime($body['expiresAt']))) {
                return ['status' => 400, 'body' => ['error' => 'expiresAt: Invalid datetime', 'errorKey' => 'share.error.validationFailed']];
            }
            $patch['expiresAt'] = $body['expiresAt'];
        }

        $existing = $this->getShareById($id);
        if ($existing === null) {
            return $this->error(404, 'share.error.notFound', 'Share not found');
        }
        if (! $this->canAdministerResource((string) $existing['resourceType'], (string) $existing['resourceId'], $userId)) {
            return $this->error(403, 'share.error.forbidden', 'You are not allowed to manage shares on this resource');
        }

        try {
            $updated = $this->updateShare($id, $patch);
            if ($updated === null) {
                return $this->error(404, 'share.error.notFound', 'Share not found');
            }

            return ['status' => 200, 'headers' => ['Cache-Control' => 'no-store'], 'body' => $updated];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update share', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'share.error.updateFailed', 'Failed to update share');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function handleDelete(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $existing = $this->getShareById($id);
        if ($existing === null) {
            return $this->error(404, 'share.error.notFound', 'Share not found');
        }
        if (! $this->canAdministerResource((string) $existing['resourceType'], (string) $existing['resourceId'], $userId)) {
            return $this->error(403, 'share.error.forbidden', 'You are not allowed to manage shares on this resource');
        }

        try {
            $this->revokeShareById($id);

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to revoke share', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'share.error.revokeFailed', 'Failed to revoke share');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    public function handleList(string $resourceType, string $resourceId, array $query, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->canAdministerResource($resourceType, $resourceId, $userId)) {
            return $this->error(403, 'share.error.forbidden', 'You are not allowed to manage shares on this resource');
        }

        $rawPt = $query['principalType'] ?? null;
        $principalType = is_string($rawPt) && in_array($rawPt, self::PRINCIPAL_TYPES, true) ? $rawPt : null;
        $rawLimit = isset($query['limit']) && is_scalar($query['limit']) ? (int) $query['limit'] : 0;
        $limit = min(self::MAX_LIST_LIMIT, max(1, $rawLimit !== 0 ? $rawLimit : 50));
        $offset = isset($query['offset']) && is_scalar($query['offset']) ? min(2_147_483_647, max(0, (int) $query['offset'])) : 0;

        try {
            return [
                'status' => 200,
                'headers' => ['Cache-Control' => 'no-store'],
                'body' => $this->listShares($resourceType, $resourceId, [
                    'principalType' => $principalType,
                    'limit' => $limit,
                    'offset' => $offset,
                ]),
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list shares', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'share.error.listFailed', 'Failed to list shares');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    public function handleReadRole(string $resourceType, string $resourceId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        /** @var list<string> $teamIds */
        $teamIds = isset($session['teamIds']) && is_array($session['teamIds'])
            ? array_values(array_filter($session['teamIds'], is_string(...)))
            : [];

        try {
            $role = $this->getEffectiveRole($resourceType, $resourceId, $userId, $teamIds);

            return [
                'status' => 200,
                'headers' => ['Cache-Control' => 'no-store'],
                'body' => ['role' => $role],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read effective role', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'share.error.readFailed', 'Failed to read effective role');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    public function handleCreateLink(array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $errors = [];
        $resourceType = $body['resourceType'] ?? null;
        $resourceId = $body['resourceId'] ?? null;
        $role = $body['role'] ?? null;
        $expiresAt = $body['expiresAt'] ?? null;
        if (! is_string($resourceType) || $resourceType === '' || mb_strlen($resourceType) > 255) {
            $errors[] = 'resourceType: Expected non-empty string';
        }
        if (! is_string($resourceId) || $resourceId === '' || mb_strlen($resourceId) > 255) {
            $errors[] = 'resourceId: Expected non-empty string';
        }
        if (! is_string($role) || ! in_array($role, self::SHARE_ROLES, true)) {
            $errors[] = 'role: Invalid role';
        }
        if ($expiresAt !== null && (! is_string($expiresAt) || ! self::isValidIsoDatetime($expiresAt))) {
            $errors[] = 'expiresAt: Invalid datetime';
        }
        if ($errors !== []) {
            return ['status' => 400, 'body' => ['error' => implode(', ', $errors), 'errorKey' => 'share.error.validationFailed']];
        }

        /** @var string $resourceType */
        /** @var string $resourceId */
        /** @var string $role */
        /** @var string|null $expiresAt */
        if (! $this->canAdministerResource($resourceType, $resourceId, $userId)) {
            return $this->error(403, 'share.error.forbidden', 'You are not allowed to manage shares on this resource');
        }

        try {
            $link = $this->createShareLink([
                'resourceType' => $resourceType,
                'resourceId' => $resourceId,
                'role' => $role,
                'expiresAt' => $expiresAt,
                'createdBy' => $userId,
            ]);

            return ['status' => 201, 'headers' => ['Cache-Control' => 'no-store'], 'body' => $link];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create share link', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'share.error.linkCreateFailed', 'Failed to create share link');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    public function handleListLinks(string $resourceType, string $resourceId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->canAdministerResource($resourceType, $resourceId, $userId)) {
            return $this->error(403, 'share.error.forbidden', 'You are not allowed to manage shares on this resource');
        }

        try {
            return [
                'status' => 200,
                'headers' => ['Cache-Control' => 'no-store'],
                'body' => ['data' => $this->listShareLinks($resourceType, $resourceId)],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list share links', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'share.error.linkListFailed', 'Failed to list share links');
        }
    }

    /** @return array{status:int,body:array<string,mixed>,headers:array<string,string>} */
    public function handleResolveLink(string $slug): array
    {
        if ($slug === '') {
            $err = $this->error(400, 'share.error.missingSlug', 'Slug is required');
            $err['headers'] = ['Cache-Control' => 'no-store'];

            return $err;
        }

        try {
            $link = $this->resolveShareLink($slug);
            if ($link === null) {
                $err = $this->error(404, 'share.error.linkNotFound', 'Share link not found');
                $err['headers'] = ['Cache-Control' => 'no-store'];

                return $err;
            }

            return ['status' => 200, 'headers' => ['Cache-Control' => 'no-store'], 'body' => $link];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to resolve share link', ['error' => $error]);
            $err = $this->error(500, 'share.error.linkResolveFailed', 'Failed to resolve share link');
            $err['headers'] = ['Cache-Control' => 'no-store'];

            return $err;
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    public function handleRevokeLink(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $existing = $this->getShareLinkById($id);
        if ($existing === null) {
            return $this->error(404, 'share.error.linkNotFound', 'Share link not found');
        }
        if (! $this->canAdministerResource((string) $existing['resourceType'], (string) $existing['resourceId'], $userId)) {
            return $this->error(403, 'share.error.forbidden', 'You are not allowed to manage shares on this resource');
        }

        try {
            $link = $this->revokeShareLink($id);
            if ($link === null) {
                return $this->error(404, 'share.error.linkNotFound', 'Share link not found');
            }

            return ['status' => 200, 'headers' => ['Cache-Control' => 'no-store'], 'body' => $link];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to revoke share link', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'share.error.linkRevokeFailed', 'Failed to revoke share link');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<string>}
     */
    private static function validateGrant(array $body): array
    {
        $errors = [];
        $data = [];
        foreach (['resourceType', 'resourceId', 'principalId'] as $field) {
            $v = $body[$field] ?? null;
            if (! is_string($v) || $v === '' || mb_strlen($v) > 255) {
                $errors[] = "{$field}: Expected non-empty string";
            } else {
                $data[$field] = $v;
            }
        }
        $pt = $body['principalType'] ?? null;
        if (! is_string($pt) || ! in_array($pt, self::PRINCIPAL_TYPES, true)) {
            $errors[] = 'principalType: Invalid principal type';
        } else {
            $data['principalType'] = $pt;
        }
        $role = $body['role'] ?? null;
        if (! is_string($role) || ! in_array($role, self::SHARE_ROLES, true)) {
            $errors[] = 'role: Invalid role';
        } else {
            $data['role'] = $role;
        }
        $expiresAt = $body['expiresAt'] ?? null;
        if ($expiresAt !== null && (! is_string($expiresAt) || ! self::isValidIsoDatetime($expiresAt))) {
            $errors[] = 'expiresAt: Invalid datetime';
        } else {
            $data['expiresAt'] = $expiresAt;
        }

        return ['data' => $data, 'errors' => $errors];
    }

    private static function isValidIsoDatetime(string $value): bool
    {
        return preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/', $value) === 1;
    }

    private static function isDuplicateGrant(Throwable $error): bool
    {
        $code = (string) $error->getCode();
        if (in_array($code, ['23505', 'SQLITE_CONSTRAINT_UNIQUE', 'ER_DUP_ENTRY'], true)) {
            return true;
        }

        return preg_match('/unique constraint|duplicate key/i', $error->getMessage()) === 1;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeShare(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'resourceType' => (string) $row['resourceType'],
            'resourceId' => (string) $row['resourceId'],
            'principalType' => (string) $row['principalType'],
            'principalId' => (string) $row['principalId'],
            'role' => (string) $row['role'],
            'grantedBy' => isset($row['grantedBy']) ? (string) $row['grantedBy'] : null,
            'expiresAt' => isset($row['expiresAt']) ? (string) $row['expiresAt'] : null,
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeLink(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'resourceType' => (string) $row['resourceType'],
            'resourceId' => (string) $row['resourceId'],
            'slug' => (string) $row['slug'],
            'role' => (string) $row['role'],
            'createdBy' => isset($row['createdBy']) ? (string) $row['createdBy'] : null,
            'expiresAt' => isset($row['expiresAt']) ? (string) $row['expiresAt'] : null,
            'revokedAt' => isset($row['revokedAt']) ? (string) $row['revokedAt'] : null,
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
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
