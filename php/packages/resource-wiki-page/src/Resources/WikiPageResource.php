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
use Ramsey\Uuid\Uuid;
use Throwable;

/**
 * Wiki/docs page CRUD with slugs, nested parents (breadcrumbs), cycle
 * protection, space-scoped permissions, and optional search-bond indexing
 * (`@molecule/api-resource-wiki-page`).
 */
final class WikiPageResource
{
    public const string PAGES_TABLE = 'wiki_pages';

    public const string SPACES_TABLE = 'wiki_spaces';

    public const string SLUG_REGEX = '/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/';

    /** @var array<string,mixed> */
    private const array INDEX_SCHEMA = [
        'fields' => [
            'title' => 'text',
            'body' => 'text',
            'space_id' => 'keyword',
            'slug' => 'keyword',
            'is_published' => 'boolean',
        ],
        'searchableFields' => ['title', 'body'],
        'filterableFields' => ['space_id', 'is_published'],
    ];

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
        $now = $driver === 'pgsql' ? 'current_timestamp' : "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
        $uuid = $driver === 'pgsql' ? 'uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL' : 'TEXT PRIMARY KEY NOT NULL';
        $ts = $driver === 'pgsql' ? 'timestamptz' : 'TEXT';
        $boolDefault = $driver === 'pgsql' ? 'boolean NOT NULL DEFAULT false' : 'INTEGER NOT NULL DEFAULT 0';

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "wiki_spaces" (
              "id" {$uuid},
              "owner_id" TEXT NOT NULL,
              "name" varchar(255) NOT NULL,
              "slug" varchar(120) NOT NULL UNIQUE,
              "is_public" {$boolDefault},
              "visibility" varchar(20) NOT NULL DEFAULT 'private',
              "created_at" {$ts} NOT NULL DEFAULT {$now},
              "updated_at" {$ts} NOT NULL DEFAULT {$now}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "wiki_spaces_owner_id_index" ON "wiki_spaces" ("owner_id")',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "wiki_pages" (
              "id" {$uuid},
              "space_id" TEXT NOT NULL REFERENCES "wiki_spaces"("id") ON DELETE CASCADE,
              "parent_id" TEXT CHECK ("parent_id" <> "id"),
              "slug" varchar(120) NOT NULL,
              "title" varchar(255) NOT NULL,
              "body" text NOT NULL DEFAULT '',
              "position" integer NOT NULL DEFAULT 0,
              "is_published" {$boolDefault},
              "created_at" {$ts} NOT NULL DEFAULT {$now},
              "updated_at" {$ts} NOT NULL DEFAULT {$now},
              UNIQUE ("space_id", "slug"),
              UNIQUE ("space_id", "id"),
              FOREIGN KEY ("space_id", "parent_id") REFERENCES "wiki_pages" ("space_id", "id") ON DELETE CASCADE
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "wiki_pages_parent_id_index" ON "wiki_pages" ("parent_id", "space_id")',
            'CREATE INDEX IF NOT EXISTS "wiki_pages_position_index" ON "wiki_pages" ("space_id", "position")',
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

    public static function slugify(string $input): string
    {
        return Slug::slugify($input, ['maxLength' => 120]);
    }

    /** @return array<string,mixed>|null */
    public function getAccessibleSpace(string $spaceId, string $userId): ?array
    {
        $space = $this->database->getStore()->findById(self::SPACES_TABLE, $spaceId);
        if ($space === null) {
            return null;
        }
        $isPublic = (bool) ($space['is_public'] ?? false);
        if ($space['owner_id'] !== $userId && ! $isPublic) {
            return null;
        }

        return $space;
    }

    /**
     * @param  array{parent_id?:?string,has_parent_filter?:bool,is_published?:?bool}  $opts
     * @return list<array<string,mixed>>
     */
    public function listPagesInSpace(string $spaceId, array $opts = []): array
    {
        $isPgsql = $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';
        $where = [['field' => 'space_id', 'operator' => '=', 'value' => $spaceId]];

        if (array_key_exists('parent_id', $opts)) {
            if ($opts['parent_id'] === null) {
                $where[] = ['field' => 'parent_id', 'operator' => 'is_null'];
            } else {
                $where[] = ['field' => 'parent_id', 'operator' => '=', 'value' => $opts['parent_id']];
            }
        }
        if (isset($opts['is_published'])) {
            $where[] = ['field' => 'is_published', 'operator' => '=', 'value' => $isPgsql ? $opts['is_published'] : ($opts['is_published'] ? 1 : 0)];
        }

        $rows = $this->database->getStore()->findMany(self::PAGES_TABLE, [
            'where' => $where,
            'orderBy' => [
                ['field' => 'position', 'direction' => 'asc'],
                ['field' => 'created_at', 'direction' => 'asc'],
                ['field' => 'id', 'direction' => 'asc'],
            ],
        ]);

        return array_map(self::normalizePage(...), $rows);
    }

    /** @return array<string,mixed>|null */
    public function getPageById(string $pageId): ?array
    {
        $row = $this->database->getStore()->findById(self::PAGES_TABLE, $pageId);

        return $row !== null ? self::normalizePage($row) : null;
    }

    /** @return array<string,mixed>|null */
    public function getPageBySlug(string $spaceId, string $slug): ?array
    {
        $row = $this->database->getStore()->findOne(self::PAGES_TABLE, [
            ['field' => 'space_id', 'operator' => '=', 'value' => $spaceId],
            ['field' => 'slug', 'operator' => '=', 'value' => $slug],
        ]);

        return $row !== null ? self::normalizePage($row) : null;
    }

    /** @return list<array{id:string,slug:string,title:string}> */
    public function getBreadcrumbs(string $pageId, int $maxDepth = 10): array
    {
        $trail = [];
        /** @var array<string,true> $seen */
        $seen = [];
        $current = $this->getPageById($pageId);
        $spaceId = $current !== null ? (string) $current['space_id'] : null;

        while (
            $current !== null
            && $current['space_id'] === $spaceId
            && ! isset($seen[(string) $current['id']])
            && count($trail) < $maxDepth
        ) {
            $cid = (string) $current['id'];
            $seen[$cid] = true;
            array_unshift($trail, [
                'id' => $cid,
                'slug' => (string) $current['slug'],
                'title' => (string) $current['title'],
            ]);
            $parentId = $current['parent_id'];
            if (! is_string($parentId) || $parentId === '' || count($trail) >= $maxDepth) {
                break;
            }
            $current = $this->getPageById($parentId);
        }

        return $trail;
    }

    /**
     * @param  array{space_id:string,parent_id?:?string,slug:string,title:string,body?:string,position?:int,is_published?:bool}  $data
     * @return array<string,mixed>
     */
    public function createPage(array $data): array
    {
        $parentId = $data['parent_id'] ?? null;
        $isPgsql = $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';
        $isPublished = $data['is_published'] ?? false;

        $page = $this->writeHierarchy($data['space_id'], function () use ($data, $parentId, $isPgsql, $isPublished): array {
            $this->assertSlugAvailable($data['space_id'], $data['slug']);
            if ($parentId !== null && $parentId !== '') {
                $this->validateParent($data['space_id'], $parentId);
            }
            $result = $this->database->getStore()->create(self::PAGES_TABLE, [
                'space_id' => $data['space_id'],
                'parent_id' => $parentId,
                'slug' => $data['slug'],
                'title' => $data['title'],
                'body' => $data['body'] ?? '',
                'position' => $data['position'] ?? 0,
                'is_published' => $isPgsql ? $isPublished : ($isPublished ? 1 : 0),
            ]);
            /** @var array<string,mixed> $row */
            $row = $result['data'];

            return self::normalizePage($row);
        });

        $this->indexPage($page);

        return $page;
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updatePage(string $pageId, array $patch): ?array
    {
        $isPgsql = $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';
        $dbPatch = $patch;
        if (array_key_exists('is_published', $dbPatch) && is_bool($dbPatch['is_published'])) {
            $dbPatch['is_published'] = $isPgsql ? $dbPatch['is_published'] : ($dbPatch['is_published'] ? 1 : 0);
        }

        $doUpdate = function () use ($pageId, $dbPatch): ?array {
            $this->database->getStore()->updateById(
                self::PAGES_TABLE,
                $pageId,
                array_merge(['updated_at' => self::isoNow()], $dbPatch),
            );

            return $this->getPageById($pageId);
        };

        if (
            array_key_exists('parent_id', $patch)
            || array_key_exists('space_id', $patch)
            || array_key_exists('slug', $patch)
        ) {
            $page = $this->getPageById($pageId);
            if ($page === null) {
                return null;
            }
            $next = $this->writeHierarchy((string) $page['space_id'], function () use ($pageId, $patch, $doUpdate): ?array {
                $current = $this->getPageById($pageId);
                if ($current === null) {
                    return null;
                }
                $spaceId = isset($patch['space_id']) && is_string($patch['space_id'])
                    ? $patch['space_id']
                    : (string) $current['space_id'];
                if (array_key_exists('slug', $patch) || array_key_exists('space_id', $patch)) {
                    $slug = isset($patch['slug']) && is_string($patch['slug']) ? $patch['slug'] : (string) $current['slug'];
                    $this->assertSlugAvailable($spaceId, $slug, $pageId);
                }
                $parentId = array_key_exists('parent_id', $patch) ? $patch['parent_id'] : $current['parent_id'];
                if (is_string($parentId) && $parentId !== '') {
                    $this->validateParent($spaceId, $parentId, $pageId);
                }

                return $doUpdate();
            });
        } else {
            $next = $doUpdate();
        }

        if ($next !== null) {
            $this->indexPage($next);
        }

        return $next;
    }

    public function deletePage(string $pageId): bool
    {
        $page = $this->getPageById($pageId);
        if ($page !== null) {
            /** @var array<string,true> $deleted */
            $deleted = [];
            $this->writeHierarchy((string) $page['space_id'], function () use ($pageId, &$deleted): void {
                $current = $this->getPageById($pageId);
                if ($current !== null) {
                    $this->deletePageTree($current, $deleted);
                }
            });
            $search = $this->bonds->get('search');
            if (is_object($search) && is_callable([$search, 'deleteDocument'])) {
                $fn = [$search, 'deleteDocument'];
                foreach (array_keys($deleted) as $id) {
                    try {
                        $fn(self::PAGES_TABLE, $id);
                    } catch (Throwable) {
                        // Best-effort index cleanup
                    }
                }
            }
        }

        return true;
    }

    public function countPagesInSpace(string $spaceId): int
    {
        return $this->database->getStore()->count(self::PAGES_TABLE, [
            ['field' => 'space_id', 'operator' => '=', 'value' => $spaceId],
        ]);
    }

    /**
     * Dispatch an HTTP request against the wiki-page router (mounted at `/` or `/pages`).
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
        if (str_starts_with($cleanPath, '/pages')) {
            $cleanPath = substr($cleanPath, 6);
            if ($cleanPath === '') {
                $cleanPath = '/';
            }
        }

        if ($cleanPath === '/' && $upper === 'GET') {
            return $this->handleList($query, $session);
        }
        if ($cleanPath === '/' && $upper === 'POST') {
            return $this->handleCreate($body, $session);
        }
        if (preg_match('#^/by-slug/([^/]+)/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleBySlug($m[1], $m[2], $session);
        }
        if (preg_match('#^/([^/]+)/breadcrumbs$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleBreadcrumbs($m[1], $session);
        }
        if (preg_match('#^/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->handleRead($m[1], $session),
                'PUT' => $this->handleUpdate($m[1], $body, $session),
                'DELETE' => $this->handleDelete($m[1], $session),
                default => ['status' => 404, 'body' => ['error' => 'Page not found']],
            };
        }

        return ['status' => 404, 'body' => ['error' => 'Page not found']];
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleList(array $query, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
        }

        // Validate query
        if (array_key_exists('space_id', $query) && (! is_string($query['space_id']) || ! Uuid::isValid($query['space_id']))) {
            return ['status' => 400, 'body' => ['error' => 'Validation failed']];
        }
        if (array_key_exists('parent_id', $query) && $query['parent_id'] !== null && (! is_string($query['parent_id']) || ! Uuid::isValid($query['parent_id']))) {
            return ['status' => 400, 'body' => ['error' => 'Validation failed']];
        }
        $isPublished = null;
        if (array_key_exists('is_published', $query) && $query['is_published'] !== null) {
            $raw = $query['is_published'];
            if (is_bool($raw)) {
                $isPublished = $raw;
            } elseif (is_string($raw) && in_array(strtolower($raw), ['true', '1', 'yes', 'on', 'y'], true)) {
                $isPublished = true;
            } elseif (is_string($raw) && in_array(strtolower($raw), ['false', '0', 'no', 'off', 'n'], true)) {
                $isPublished = false;
            } else {
                return ['status' => 400, 'body' => ['error' => 'Validation failed']];
            }
        }

        if (! isset($query['space_id'])) {
            return ['status' => 400, 'body' => ['error' => $this->i18n->t('wiki.spaceIdRequired', null, ['defaultValue' => 'space_id is required'])]];
        }
        $spaceId = (string) $query['space_id'];

        $space = $this->getAccessibleSpace($spaceId, $userId);
        if ($space === null) {
            return ['status' => 404, 'body' => ['error' => $this->i18n->t('wiki.spaceNotFound', null, ['defaultValue' => 'Space not found'])]];
        }

        $opts = [];
        if (array_key_exists('parent_id', $query)) {
            $opts['parent_id'] = is_string($query['parent_id']) ? $query['parent_id'] : null;
        }
        if ($isPublished !== null) {
            $opts['is_published'] = $isPublished;
        }

        return ['status' => 200, 'body' => $this->listPagesInSpace($spaceId, $opts)];
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleBySlug(string $spaceId, string $slug, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
        }

        $space = $this->getAccessibleSpace($spaceId, $userId);
        if ($space === null) {
            return ['status' => 404, 'body' => ['error' => $this->i18n->t('wiki.spaceNotFound', null, ['defaultValue' => 'Space not found'])]];
        }
        $page = $this->getPageBySlug($spaceId, $slug);
        if ($page === null) {
            return ['status' => 404, 'body' => ['error' => $this->i18n->t('wiki.pageNotFound', null, ['defaultValue' => 'Page not found'])]];
        }

        return ['status' => 200, 'body' => $page];
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleBreadcrumbs(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
        }

        $page = $this->getPageById($id);
        if ($page === null || $this->getAccessibleSpace((string) $page['space_id'], $userId) === null) {
            return ['status' => 404, 'body' => ['error' => $this->i18n->t('wiki.pageNotFound', null, ['defaultValue' => 'Page not found'])]];
        }

        return ['status' => 200, 'body' => $this->getBreadcrumbs((string) $page['id'])];
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleRead(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
        }

        $page = $this->getPageById($id);
        if ($page === null || $this->getAccessibleSpace((string) $page['space_id'], $userId) === null) {
            return ['status' => 404, 'body' => ['error' => $this->i18n->t('wiki.pageNotFound', null, ['defaultValue' => 'Page not found'])]];
        }

        return ['status' => 200, 'body' => $page];
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreate(array $body, ?array $session): array
    {
        $validation = self::validatePagePayload($body, true);
        if ($validation['errors'] !== []) {
            return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => $validation['errors']]];
        }

        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
        }

        /** @var array{space_id:string,parent_id?:?string,slug?:string,title:string,body?:string,position?:int,is_published?:bool} $parsed */
        $parsed = $validation['data'];
        $space = $this->getAccessibleSpace($parsed['space_id'], $userId);
        if ($space === null || $space['owner_id'] !== $userId) {
            return ['status' => 404, 'body' => ['error' => $this->i18n->t('wiki.spaceNotFound', null, ['defaultValue' => 'Space not found'])]];
        }

        $slug = $parsed['slug'] ?? self::slugify($parsed['title']);
        try {
            $created = $this->createPage(array_merge($parsed, ['slug' => $slug]));

            return ['status' => 201, 'body' => $created];
        } catch (WikiSlugConflictError) {
            return [
                'status' => 409,
                'body' => [
                    'error' => $this->i18n->t('resource.error.pageSlugConflict', null, ['defaultValue' => 'A page already uses this slug']),
                    'errorKey' => 'resource.error.pageSlugConflict',
                ],
            ];
        } catch (InvalidWikiParentError) {
            return [
                'status' => 400,
                'body' => [
                    'error' => $this->i18n->t('resource.error.invalidPageParent', null, ['defaultValue' => 'Invalid wiki page parent']),
                    'errorKey' => 'resource.error.invalidPageParent',
                ],
            ];
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUpdate(string $id, array $body, ?array $session): array
    {
        $validation = self::validatePagePayload($body, false);
        if ($validation['errors'] !== []) {
            return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => $validation['errors']]];
        }

        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
        }

        $page = $this->getPageById($id);
        if ($page === null) {
            return ['status' => 404, 'body' => ['error' => $this->i18n->t('wiki.pageNotFound', null, ['defaultValue' => 'Page not found'])]];
        }
        $space = $this->getAccessibleSpace((string) $page['space_id'], $userId);
        if ($space === null || $space['owner_id'] !== $userId) {
            return ['status' => 404, 'body' => ['error' => $this->i18n->t('wiki.pageNotFound', null, ['defaultValue' => 'Page not found'])]];
        }

        try {
            $updated = $this->updatePage((string) $page['id'], $validation['data']);

            return ['status' => 200, 'body' => $updated ?? []];
        } catch (WikiSlugConflictError) {
            return [
                'status' => 409,
                'body' => [
                    'error' => $this->i18n->t('resource.error.pageSlugConflict', null, ['defaultValue' => 'A page already uses this slug']),
                    'errorKey' => 'resource.error.pageSlugConflict',
                ],
            ];
        } catch (InvalidWikiParentError) {
            return [
                'status' => 400,
                'body' => [
                    'error' => $this->i18n->t('resource.error.invalidPageParent', null, ['defaultValue' => 'Invalid wiki page parent']),
                    'errorKey' => 'resource.error.invalidPageParent',
                ],
            ];
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleDelete(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
        }

        $page = $this->getPageById($id);
        if ($page === null) {
            return ['status' => 404, 'body' => ['error' => $this->i18n->t('wiki.pageNotFound', null, ['defaultValue' => 'Page not found'])]];
        }
        $space = $this->getAccessibleSpace((string) $page['space_id'], $userId);
        if ($space === null || $space['owner_id'] !== $userId) {
            return ['status' => 404, 'body' => ['error' => $this->i18n->t('wiki.pageNotFound', null, ['defaultValue' => 'Page not found'])]];
        }

        $this->deletePage((string) $page['id']);

        return ['status' => 204, 'body' => null];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<string>}
     */
    private static function validatePagePayload(array $body, bool $create): array
    {
        $errors = [];
        $data = [];

        if ($create) {
            if (! is_string($body['space_id'] ?? null) || ! Uuid::isValid($body['space_id'])) {
                $errors[] = 'space_id: Invalid UUID';
            } else {
                $data['space_id'] = $body['space_id'];
            }
            if (! is_string($body['title'] ?? null) || mb_strlen($body['title']) < 1 || mb_strlen($body['title']) > 255) {
                $errors[] = 'title: Expected string (1..255)';
            } else {
                $data['title'] = $body['title'];
            }
        } elseif (array_key_exists('title', $body)) {
            if (! is_string($body['title']) || mb_strlen($body['title']) < 1 || mb_strlen($body['title']) > 255) {
                $errors[] = 'title: Expected string (1..255)';
            } else {
                $data['title'] = $body['title'];
            }
        }

        if (array_key_exists('parent_id', $body)) {
            if ($body['parent_id'] !== null && (! is_string($body['parent_id']) || ! Uuid::isValid($body['parent_id']))) {
                $errors[] = 'parent_id: Invalid UUID';
            } else {
                $data['parent_id'] = $body['parent_id'];
            }
        }
        if (array_key_exists('slug', $body)) {
            if (
                ! is_string($body['slug'])
                || mb_strlen($body['slug']) < 1
                || mb_strlen($body['slug']) > 120
                || preg_match(self::SLUG_REGEX, $body['slug']) !== 1
            ) {
                $errors[] = 'slug: Invalid slug format';
            } else {
                $data['slug'] = $body['slug'];
            }
        }
        if (array_key_exists('body', $body)) {
            if (! is_string($body['body']) || mb_strlen($body['body']) > 500_000) {
                $errors[] = 'body: Expected string (<=500000)';
            } else {
                $data['body'] = $body['body'];
            }
        }
        if (array_key_exists('position', $body)) {
            if (! is_int($body['position']) || $body['position'] < -2_147_483_648 || $body['position'] > 2_147_483_647) {
                $errors[] = 'position: Expected int32';
            } else {
                $data['position'] = $body['position'];
            }
        }
        if (array_key_exists('is_published', $body)) {
            if (! is_bool($body['is_published'])) {
                $errors[] = 'is_published: Expected boolean';
            } else {
                $data['is_published'] = $body['is_published'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @template T
     *
     * @param  Closure():T  $operation
     * @return T
     */
    private function writeHierarchy(string $spaceId, Closure $operation): mixed
    {
        if (! $this->database->hasPool()) {
            return $operation();
        }

        return $this->database->getPool()->transaction(function () use ($spaceId, $operation): mixed {
            $this->database->getStore()->updateById(self::SPACES_TABLE, $spaceId, ['id' => $spaceId]);

            return $operation();
        });
    }

    private function validateParent(string $spaceId, string $parentId, ?string $pageId = null): void
    {
        /** @var array<string,true> $seen */
        $seen = $pageId !== null ? [$pageId => true] : [];
        $nextId = $parentId;
        while ($nextId !== null && $nextId !== '') {
            if (isset($seen[$nextId])) {
                throw new InvalidWikiParentError;
            }
            $seen[$nextId] = true;
            $parent = $this->getPageById($nextId);
            if ($parent === null || $parent['space_id'] !== $spaceId) {
                throw new InvalidWikiParentError;
            }
            $nextId = is_string($parent['parent_id']) ? $parent['parent_id'] : null;
        }
    }

    private function assertSlugAvailable(string $spaceId, string $slug, ?string $pageId = null): void
    {
        $existing = $this->getPageBySlug($spaceId, $slug);
        if ($existing !== null && $existing['id'] !== $pageId) {
            throw new WikiSlugConflictError;
        }
    }

    /**
     * @param  array<string,mixed>  $page
     * @param  array<string,true>  $visited
     */
    private function deletePageTree(array $page, array &$visited): void
    {
        $pid = (string) $page['id'];
        if (isset($visited[$pid])) {
            return;
        }
        $visited[$pid] = true;

        $store = $this->database->getStore();
        $children = $store->findMany(self::PAGES_TABLE, [
            'where' => [['field' => 'parent_id', 'operator' => '=', 'value' => $pid]],
        ]);
        $hasForeign = false;
        foreach ($children as $child) {
            if ($child['space_id'] !== $page['space_id']) {
                $hasForeign = true;
                break;
            }
        }
        if ($hasForeign) {
            $store->updateMany(
                self::PAGES_TABLE,
                [
                    ['field' => 'parent_id', 'operator' => '=', 'value' => $pid],
                    ['field' => 'space_id', 'operator' => '!=', 'value' => $page['space_id']],
                ],
                ['parent_id' => null],
            );
        }
        foreach ($children as $child) {
            if ($child['space_id'] === $page['space_id']) {
                $this->deletePageTree($child, $visited);
            }
        }
        $store->deleteById(self::PAGES_TABLE, $pid);
    }

    /** @param array<string,mixed> $page */
    private function indexPage(array $page): void
    {
        $search = $this->bonds->get('search');
        if (! is_object($search)) {
            return;
        }
        try {
            if (is_callable([$search, 'createIndex'])) {
                $create = [$search, 'createIndex'];
                $create(self::PAGES_TABLE, self::INDEX_SCHEMA);
            }
            if (is_callable([$search, 'index'])) {
                $idx = [$search, 'index'];
                $idx(self::PAGES_TABLE, (string) $page['id'], [
                    'title' => $page['title'],
                    'body' => $page['body'],
                    'space_id' => $page['space_id'],
                    'slug' => $page['slug'],
                    'is_published' => $page['is_published'],
                ]);
            }
        } catch (Throwable) {
            // Best-effort search indexing
        }
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizePage(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'space_id' => (string) $row['space_id'],
            'parent_id' => isset($row['parent_id']) ? (string) $row['parent_id'] : null,
            'slug' => (string) $row['slug'],
            'title' => (string) $row['title'],
            'body' => (string) ($row['body'] ?? ''),
            'position' => (int) ($row['position'] ?? 0),
            'is_published' => (bool) ($row['is_published'] ?? false),
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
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
