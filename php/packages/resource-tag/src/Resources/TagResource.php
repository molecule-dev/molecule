<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Molecule\Utilities\Slug;
use Throwable;

/**
 * Shared global tag taxonomy and polymorphic resource tagging resource with
 * admin-gated taxonomy mutations and fail-closed cross-resource ownership
 * resolvers (`@molecule/api-resource-tag`).
 */
final class TagResource
{
    public const string TAGS_TABLE = 'tags';

    public const string RESOURCE_TAGS_TABLE = 'resource_tags';

    public const string PERMISSION_ACTION = 'manage';

    public const string PERMISSION_RESOURCE = 'tag';

    public const string ADMIN_PERMISSION = 'tag:manage';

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

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "tags" (
              "id" {$uuid},
              "name" VARCHAR(100) NOT NULL,
              "slug" VARCHAR(120) NOT NULL UNIQUE,
              "color" VARCHAR(7),
              "description" TEXT,
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now}
            )
            SQL,
            <<<SQL
            CREATE TABLE IF NOT EXISTS "resource_tags" (
              "id" {$uuid},
              "tagId" TEXT NOT NULL REFERENCES "tags"("id") ON DELETE CASCADE,
              "resourceType" VARCHAR(50) NOT NULL,
              "resourceId" TEXT NOT NULL,
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              UNIQUE("tagId", "resourceType", "resourceId")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_resource_tags_resource" ON "resource_tags"("resourceType", "resourceId")',
        ];
    }

    public function createTables(?string $driver = null): void
    {
        $pool = $this->database->getPool();
        $resolved = $driver ?? $pool->getDriverName();
        if ($resolved === 'sqlite') {
            $pool->statement('PRAGMA foreign_keys = ON');
        }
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

    /** @param array{resourceType:string,resourceId:string,userId:string} $context */
    public function isTagWriteAuthorized(array $context): bool
    {
        $resolver = $this->ownershipResolvers[$context['resourceType']] ?? null;
        if ($resolver === null) {
            return false;
        }
        try {
            return $resolver($context) === true;
        } catch (Throwable $error) {
            $this->bonds->getLogger()->warn('tag ownership resolver threw; denying tag write', [
                'resourceType' => $context['resourceType'],
                'resourceId' => $context['resourceId'],
                'error' => $error,
            ]);

            return false;
        }
    }

    /** @param array<string,mixed>|null $session */
    public static function isTagAdmin(?array $session): bool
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
     * Dispatch an HTTP request against the tag routes.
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
    ): array {
        $upper = strtoupper($method);
        $cleanPath = '/'.trim($path, '/');

        if ($cleanPath === '/tags' && $upper === 'POST') {
            return $this->handleCreate($body, $session);
        }
        if ($cleanPath === '/tags' && $upper === 'GET') {
            return $this->handleList();
        }
        if ($cleanPath === '/tags/popular' && $upper === 'GET') {
            return $this->handlePopular($query);
        }
        if (preg_match('#^/tags/([^/]+)/resources$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleGetBySlug($m[1], $query);
        }
        if (preg_match('#^/tags/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->handleRead($m[1]),
                'PATCH' => $this->handleUpdate($m[1], $body, $session),
                'DELETE' => $this->handleDelete($m[1], $session),
                default => $this->error(404, 'tag.error.notFound', 'Tag not found'),
            };
        }
        if (preg_match('#^/([^/]+)/([^/]+)/tags/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'DELETE') {
            return $this->handleRemoveTag($m[1], $m[2], $m[3], $session);
        }
        if (preg_match('#^/([^/]+)/([^/]+)/tags$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handleAddTag($m[1], $m[2], $body, $session);
        }

        return $this->error(404, 'tag.error.notFound', 'Tag not found');
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreate(array $body, ?array $session): array
    {
        if (self::sessionUserId($session) === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! self::isTagAdmin($session)) {
            return $this->error(403, 'tag.error.forbidden', 'Admin access required to manage tags');
        }

        $rawName = $body['name'] ?? null;
        if (! is_string($rawName) || trim($rawName) === '') {
            return $this->error(400, 'tag.error.nameRequired', 'Tag name is required');
        }

        $baseSlug = Slug::slugify($rawName, ['maxLength' => 255]);
        if ($baseSlug === '') {
            return $this->error(400, 'tag.error.invalidName', 'Tag name is invalid');
        }

        $store = $this->database->getStore();
        $slug = Slug::uniqueSlug(
            $rawName,
            static fn (string $candidate): bool => $store->findOne(self::TAGS_TABLE, [
                ['field' => 'slug', 'operator' => '=', 'value' => $candidate],
            ]) !== null,
            ['maxLength' => 255],
        );

        try {
            $result = $store->create(self::TAGS_TABLE, [
                'name' => trim($rawName),
                'slug' => $slug,
                'color' => isset($body['color']) && is_string($body['color']) ? $body['color'] : null,
                'description' => isset($body['description']) && is_string($body['description']) ? $body['description'] : null,
            ]);
            /** @var array<string,mixed> $tag */
            $tag = $result['data'];

            return ['status' => 201, 'body' => self::normalizeTag($tag)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create tag', ['slug' => $slug, 'error' => $error]);

            return $this->error(500, 'tag.error.createFailed', 'Failed to create tag');
        }
    }

    /** @return array{status:int,body:mixed} */
    private function handleList(): array
    {
        try {
            $rows = $this->database->getStore()->findMany(self::TAGS_TABLE, [
                'orderBy' => [['field' => 'name', 'direction' => 'asc']],
            ]);

            return ['status' => 200, 'body' => array_map(self::normalizeTag(...), $rows)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list tags', ['error' => $error]);

            return $this->error(500, 'tag.error.listFailed', 'Failed to list tags');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    private function handlePopular(array $query): array
    {
        $raw = $query['limit'] ?? null;
        $num = is_numeric($raw) ? (int) $raw : 0;
        $limit = min(max($num > 0 ? $num : 20, 1), 100);

        try {
            $result = $this->database->query(
                'SELECT t."id", t."name", t."slug", t."color", COUNT(rt."id") AS "count" '
                .'FROM "tags" t '
                .'LEFT JOIN "resource_tags" rt ON rt."tagId" = t."id" '
                .'GROUP BY t."id", t."name", t."slug", t."color" '
                .'ORDER BY COUNT(rt."id") DESC, t."name" ASC '
                .'LIMIT ?',
                [$limit],
            );
            $out = [];
            foreach ($result['rows'] as $row) {
                $out[] = [
                    'id' => (string) $row['id'],
                    'name' => (string) $row['name'],
                    'slug' => (string) $row['slug'],
                    'color' => isset($row['color']) ? (string) $row['color'] : null,
                    'count' => (int) $row['count'],
                ];
            }

            return ['status' => 200, 'body' => $out];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to fetch popular tags', ['error' => $error]);

            return $this->error(500, 'tag.error.popularFailed', 'Failed to fetch popular tags');
        }
    }

    /** @return array{status:int,body:array<string,mixed>} */
    private function handleRead(string $id): array
    {
        try {
            $tag = $this->database->getStore()->findById(self::TAGS_TABLE, $id);
            if ($tag === null) {
                return $this->error(404, 'tag.error.notFound', 'Tag not found');
            }

            return ['status' => 200, 'body' => self::normalizeTag($tag)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read tag', ['id' => $id, 'error' => $error]);

            return $this->error(500, 'tag.error.readFailed', 'Failed to read tag');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUpdate(string $id, array $body, ?array $session): array
    {
        if (self::sessionUserId($session) === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! self::isTagAdmin($session)) {
            return $this->error(403, 'tag.error.forbidden', 'Admin access required to manage tags');
        }

        $store = $this->database->getStore();
        $tag = $store->findById(self::TAGS_TABLE, $id);
        if ($tag === null) {
            return $this->error(404, 'tag.error.notFound', 'Tag not found');
        }

        $data = ['updatedAt' => self::isoNow()];
        if (array_key_exists('name', $body)) {
            $data['name'] = $body['name'];
        }
        if (array_key_exists('color', $body)) {
            $data['color'] = $body['color'];
        }
        if (array_key_exists('description', $body)) {
            $data['description'] = $body['description'];
        }

        try {
            $result = $store->updateById(self::TAGS_TABLE, $id, $data);
            /** @var array<string,mixed> $updated */
            $updated = $result['data'];

            return ['status' => 200, 'body' => self::normalizeTag($updated)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update tag', ['id' => $id, 'error' => $error]);

            return $this->error(500, 'tag.error.updateFailed', 'Failed to update tag');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleDelete(string $id, ?array $session): array
    {
        if (self::sessionUserId($session) === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! self::isTagAdmin($session)) {
            return $this->error(403, 'tag.error.forbidden', 'Admin access required to manage tags');
        }

        $store = $this->database->getStore();
        $tag = $store->findById(self::TAGS_TABLE, $id);
        if ($tag === null) {
            return $this->error(404, 'tag.error.notFound', 'Tag not found');
        }

        try {
            $store->deleteById(self::TAGS_TABLE, $id);

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete tag', ['id' => $id, 'error' => $error]);

            return $this->error(500, 'tag.error.deleteFailed', 'Failed to delete tag');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleGetBySlug(string $slug, array $query): array
    {
        $resourceType = isset($query['resourceType']) && is_string($query['resourceType']) && $query['resourceType'] !== ''
            ? $query['resourceType']
            : null;

        try {
            $store = $this->database->getStore();
            $tag = $store->findOne(self::TAGS_TABLE, [
                ['field' => 'slug', 'operator' => '=', 'value' => $slug],
            ]);
            if ($tag === null) {
                return $this->error(404, 'tag.error.notFound', 'Tag not found');
            }

            $where = [['field' => 'tagId', 'operator' => '=', 'value' => $tag['id']]];
            if ($resourceType !== null) {
                $where[] = ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType];
            }

            $resourceTags = $store->findMany(self::RESOURCE_TAGS_TABLE, [
                'where' => $where,
                'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
            ]);

            $resources = [];
            foreach ($resourceTags as $rt) {
                $resources[] = [
                    'resourceType' => (string) $rt['resourceType'],
                    'resourceId' => (string) $rt['resourceId'],
                    'taggedAt' => (string) $rt['createdAt'],
                ];
            }

            return [
                'status' => 200,
                'body' => [
                    'tag' => self::normalizeTag($tag),
                    'resources' => $resources,
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get resources by tag slug', ['slug' => $slug, 'error' => $error]);

            return $this->error(500, 'tag.error.getBySlugFailed', 'Failed to get resources by tag');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleAddTag(string $resourceType, string $resourceId, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->isTagWriteAuthorized([
            'resourceType' => $resourceType,
            'resourceId' => $resourceId,
            'userId' => $userId,
        ])) {
            return $this->error(404, 'tag.error.notFound', 'Tag not found');
        }

        $tagId = $body['tagId'] ?? null;
        if (! is_string($tagId) || $tagId === '') {
            return $this->error(400, 'tag.error.tagIdRequired', 'tagId is required');
        }

        $store = $this->database->getStore();
        $tag = $store->findById(self::TAGS_TABLE, $tagId);
        if ($tag === null) {
            return $this->error(404, 'tag.error.notFound', 'Tag not found');
        }

        $existing = $store->findOne(self::RESOURCE_TAGS_TABLE, [
            ['field' => 'tagId', 'operator' => '=', 'value' => $tagId],
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
        ]);
        if ($existing !== null) {
            return ['status' => 200, 'body' => self::normalizeResourceTag($existing)];
        }

        try {
            $result = $store->create(self::RESOURCE_TAGS_TABLE, [
                'tagId' => $tagId,
                'resourceType' => $resourceType,
                'resourceId' => $resourceId,
            ]);
            /** @var array<string,mixed> $row */
            $row = $result['data'];

            return ['status' => 201, 'body' => self::normalizeResourceTag($row)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to add tag to resource', [
                'tagId' => $tagId,
                'resourceType' => $resourceType,
                'resourceId' => $resourceId,
                'error' => $error,
            ]);

            return $this->error(500, 'tag.error.addFailed', 'Failed to add tag to resource');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleRemoveTag(string $resourceType, string $resourceId, string $tagId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! $this->isTagWriteAuthorized([
            'resourceType' => $resourceType,
            'resourceId' => $resourceId,
            'userId' => $userId,
        ])) {
            return $this->error(404, 'tag.error.notFound', 'Tag not found');
        }

        try {
            $result = $this->database->getStore()->deleteMany(self::RESOURCE_TAGS_TABLE, [
                ['field' => 'tagId', 'operator' => '=', 'value' => $tagId],
                ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
                ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
            ]);
            if ($result['affected'] === 0) {
                return $this->error(404, 'tag.error.associationNotFound', 'Tag association not found');
            }

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to remove tag from resource', [
                'tagId' => $tagId,
                'resourceType' => $resourceType,
                'resourceId' => $resourceId,
                'error' => $error,
            ]);

            return $this->error(500, 'tag.error.removeFailed', 'Failed to remove tag from resource');
        }
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeTag(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'name' => (string) $row['name'],
            'slug' => (string) $row['slug'],
            'color' => isset($row['color']) ? (string) $row['color'] : null,
            'description' => isset($row['description']) ? (string) $row['description'] : null,
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeResourceTag(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'tagId' => (string) $row['tagId'],
            'resourceType' => (string) $row['resourceType'],
            'resourceId' => (string) $row['resourceId'],
            'createdAt' => (string) $row['createdAt'],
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
}
