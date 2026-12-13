<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Database\Connection;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use Molecule\Core\I18n;
use Molecule\Utilities\Slug;
use PDO;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * Articles resource with unique slugs, drafts, ordered tags, favorites, feeds, search, and access policy (`@molecule/api-resource-article`).
 */
final class ArticleResource
{
    public const string ARTICLES_TABLE = 'articles';

    public const string ARTICLE_TAGS_TABLE = 'article_tags';

    public const string REACTIONS_TABLE = 'reactions';

    public const string FOLLOWS_TABLE = 'follows';

    public const string ARTICLE_RESOURCE_TYPE = 'article';

    public const string FAVORITE_REACTION = 'favorite';

    public const int MAX_ARTICLES_PAGE = 100;

    /** @var list<string> */
    public const array RESERVED_ARTICLE_SLUGS = ['feed', 'tags'];

    private readonly Database $database;

    private readonly I18n $i18n;

    private int $lastCreatedMs = 0;

    public function __construct(private readonly Bonds $bonds, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    public static function schemaSql(): string
    {
        return <<<'SQL'
CREATE TABLE IF NOT EXISTS "articles" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "slug" VARCHAR(255) NOT NULL UNIQUE,
  "title" VARCHAR(300) NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "body" TEXT NOT NULL,
  "tagList" TEXT NOT NULL DEFAULT '[]',
  "authorId" TEXT NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'published')),
  "publishedAt" TEXT,
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "idx_articles_author" ON "articles" ("authorId", "updatedAt" DESC);
CREATE INDEX IF NOT EXISTS "idx_articles_status_published" ON "articles" ("status", "publishedAt" DESC, "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "idx_articles_created" ON "articles" ("createdAt");

CREATE TABLE IF NOT EXISTS "article_tags" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "articleId" TEXT NOT NULL REFERENCES "articles"("id") ON DELETE CASCADE,
  "tag" VARCHAR(100) NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0),
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("articleId", "tag")
);
CREATE INDEX IF NOT EXISTS "idx_article_tags_tag_article" ON "article_tags" ("tag", "articleId");
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /** @return list<array{method:string,path:string,handler:string,middlewares?:list<string>,optional?:string}> */
    public static function routes(): array
    {
        return [
            ['method' => 'post', 'path' => '/articles', 'handler' => 'create', 'middlewares' => ['authenticate']],
            ['method' => 'get', 'path' => '/articles', 'handler' => 'list'],
            ['method' => 'get', 'path' => '/articles/feed', 'handler' => 'feed', 'middlewares' => ['authenticate'], 'optional' => 'follows'],
            ['method' => 'get', 'path' => '/articles/tags', 'handler' => 'tags'],
            ['method' => 'get', 'path' => '/articles/:slug', 'handler' => 'read'],
            ['method' => 'put', 'path' => '/articles/:slug', 'handler' => 'update', 'middlewares' => ['authenticate']],
            ['method' => 'delete', 'path' => '/articles/:slug', 'handler' => 'del', 'middlewares' => ['authenticate']],
            ['method' => 'post', 'path' => '/articles/:slug/favorite', 'handler' => 'favorite', 'middlewares' => ['authenticate'], 'optional' => 'reactions'],
            ['method' => 'delete', 'path' => '/articles/:slug/favorite', 'handler' => 'unfavorite', 'middlewares' => ['authenticate'], 'optional' => 'reactions'],
        ];
    }

    public function uniqueArticleSlug(string $title, ?string $excludeId = null): string
    {
        return Slug::uniqueSlug(
            $title,
            function (string $slug) use ($excludeId): bool {
                if (in_array($slug, self::RESERVED_ARTICLE_SLUGS, true)) {
                    return true;
                }
                $row = $this->store()->findOne(self::ARTICLES_TABLE, [
                    ['field' => 'slug', 'operator' => '=', 'value' => $slug],
                ]);

                return $row !== null && ($excludeId === null || (string) $row['id'] !== $excludeId);
            },
            ['fallback' => 'article'],
        );
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public function createArticle(string $authorId, array $input): array
    {
        $validated = $this->validateCreateInput($input, true);
        if ($validated['issues'] !== []) {
            throw new InvalidArgumentException(self::formatIssues($validated['issues']));
        }
        $data = $validated['data'];

        $slug = $this->uniqueArticleSlug((string) $data['title']);
        /** @var list<string>|null $rawTags */
        $rawTags = $data['tagList'] ?? null;
        $tags = self::cleanTags($rawTags);
        $status = isset($data['status']) && $data['status'] === 'draft' ? 'draft' : 'published';
        $now = $this->nextCreatedAt();

        $record = [
            'slug' => $slug,
            'title' => (string) $data['title'],
            'description' => isset($data['description']) ? (string) $data['description'] : '',
            'body' => (string) $data['body'],
            'tagList' => json_encode($tags, JSON_THROW_ON_ERROR),
            'authorId' => $authorId,
            'status' => $status,
            'publishedAt' => $status === 'published' ? $now : null,
            'createdAt' => $now,
            'updatedAt' => $now,
        ];
        if (array_key_exists('metadata', $data) && is_array($data['metadata'])) {
            $record['metadata'] = json_encode($data['metadata'] === [] ? (object) [] : $data['metadata'], JSON_THROW_ON_ERROR);
        }

        $result = $this->store()->create(self::ARTICLES_TABLE, $record);
        $row = $result['data'] ?? $record;
        $this->writeTags((string) $row['id'], $tags);
        $hydrated = $this->hydrateArticles([$row], $authorId);

        return $hydrated[0];
    }

    /** @return array<string,mixed>|null */
    public function findArticleRow(string $slug): ?array
    {
        return $this->store()->findOne(self::ARTICLES_TABLE, [
            ['field' => 'slug', 'operator' => '=', 'value' => $slug],
        ]);
    }

    /** @return array<string,mixed>|null */
    public function getArticleBySlug(string $slug, ?string $viewerId = null): ?array
    {
        $row = $this->findArticleRow($slug);
        if ($row === null) {
            return null;
        }
        if (($row['status'] ?? 'published') === 'draft' && (string) $row['authorId'] !== $viewerId) {
            return null;
        }
        $hydrated = $this->hydrateArticles([$row], $viewerId);

        return $hydrated[0];
    }

    /** @return array<string,mixed>|null */
    public function getArticleById(string $id, ?string $viewerId = null): ?array
    {
        $row = $this->store()->findById(self::ARTICLES_TABLE, $id);
        if ($row === null) {
            return null;
        }
        if (($row['status'] ?? 'published') === 'draft' && (string) $row['authorId'] !== $viewerId) {
            return null;
        }
        $hydrated = $this->hydrateArticles([$row], $viewerId);

        return $hydrated[0];
    }

    /**
     * @param  array{tag?:?string,authorId?:?string,favoritedBy?:?string,status?:?string,q?:?string,limit?:?int,offset?:?int,viewerId?:?string}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function listArticles(array $options = []): array
    {
        ['limit' => $limit, 'offset' => $offset] = self::pageOf($options);
        $requestedStatus = $options['status'] ?? 'published';
        $effectiveAuthorId = isset($options['authorId']) && $options['authorId'] !== '' ? $options['authorId'] : null;
        $viewerId = isset($options['viewerId']) && $options['viewerId'] !== '' ? $options['viewerId'] : null;
        $statusFilter = 'published';

        if ($requestedStatus === 'draft') {
            if ($viewerId === null) {
                return ['data' => [], 'total' => 0, 'limit' => $limit, 'offset' => $offset];
            }
            if ($effectiveAuthorId !== null && $effectiveAuthorId !== $viewerId) {
                return ['data' => [], 'total' => 0, 'limit' => $limit, 'offset' => $offset];
            }
            $effectiveAuthorId = $viewerId;
            $statusFilter = 'draft';
        } elseif ($requestedStatus === 'all') {
            if ($viewerId !== null && ($effectiveAuthorId === null || $effectiveAuthorId === $viewerId)) {
                $effectiveAuthorId = $viewerId;
                $statusFilter = null;
            } else {
                $statusFilter = 'published';
            }
        }

        $baseWhere = [];
        if ($effectiveAuthorId !== null) {
            $baseWhere[] = ['field' => 'authorId', 'operator' => '=', 'value' => $effectiveAuthorId];
        }
        if ($statusFilter !== null) {
            $baseWhere[] = ['field' => 'status', 'operator' => '=', 'value' => $statusFilter];
        }

        $ids = $this->filteredIds($options, $baseWhere);
        if ($ids !== null && $ids === []) {
            return ['data' => [], 'total' => 0, 'limit' => $limit, 'offset' => $offset];
        }

        $where = $baseWhere;
        if ($ids !== null) {
            $where[] = ['field' => 'id', 'operator' => 'in', 'value' => $ids];
        }

        $store = $this->store();
        $rows = $store->findMany(self::ARTICLES_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::ARTICLES_TABLE, $where);

        return [
            'data' => $this->hydrateArticles($rows, $viewerId),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    /**
     * @param  array{limit?:?int,offset?:?int}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function getFeed(string $userId, array $options = []): array
    {
        ['limit' => $limit, 'offset' => $offset] = self::pageOf($options);
        $store = $this->store();

        try {
            $follows = $store->findMany(self::FOLLOWS_TABLE, [
                'where' => [
                    ['field' => 'followerId', 'operator' => '=', 'value' => $userId],
                    ['field' => 'targetType', 'operator' => '=', 'value' => 'user'],
                ],
                'select' => ['targetId'],
            ]);
        } catch (Throwable) {
            return ['data' => [], 'total' => 0, 'limit' => $limit, 'offset' => $offset];
        }

        $authors = array_map(static fn (array $f): string => (string) $f['targetId'], $follows);
        if ($authors === []) {
            return ['data' => [], 'total' => 0, 'limit' => $limit, 'offset' => $offset];
        }

        $where = [
            ['field' => 'authorId', 'operator' => 'in', 'value' => $authors],
            ['field' => 'status', 'operator' => '=', 'value' => 'published'],
        ];
        $rows = $store->findMany(self::ARTICLES_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::ARTICLES_TABLE, $where);

        return [
            'data' => $this->hydrateArticles($rows, $userId),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array{status:'ok',article:array<string,mixed>}|array{status:'not_found'}|array{status:'forbidden'}
     */
    public function updateArticle(string $slug, string $userId, array $input): array
    {
        $validated = $this->validateUpdateInput($input, true);
        if ($validated['issues'] !== []) {
            throw new InvalidArgumentException(self::formatIssues($validated['issues']));
        }
        $data = $validated['data'];

        $row = $this->findArticleRow($slug);
        if ($row === null) {
            return ['status' => 'not_found'];
        }
        $currentStatus = ($row['status'] ?? 'published') === 'draft' ? 'draft' : 'published';
        if ((string) $row['authorId'] !== $userId) {
            return $currentStatus === 'draft' ? ['status' => 'not_found'] : ['status' => 'forbidden'];
        }

        $updatedAt = self::nextUpdatedAt($row['updatedAt'] ?? null);
        $preserveSlug = $data['preserveSlug'] ?? false;
        $keepSlug = $preserveSlug === true
            || ($preserveSlug === 'published' && ($currentStatus === 'published' || ($row['publishedAt'] ?? null) !== null));

        $patch = ['updatedAt' => $updatedAt];
        if (array_key_exists('title', $data) && (string) $data['title'] !== (string) $row['title']) {
            $patch['title'] = (string) $data['title'];
            if (! $keepSlug) {
                $patch['slug'] = $this->uniqueArticleSlug((string) $data['title'], (string) $row['id']);
            }
        }
        if (array_key_exists('description', $data)) {
            $patch['description'] = (string) $data['description'];
        }
        if (array_key_exists('body', $data)) {
            $patch['body'] = (string) $data['body'];
        }
        if (array_key_exists('metadata', $data) && is_array($data['metadata'])) {
            $patch['metadata'] = json_encode($data['metadata'] === [] ? (object) [] : $data['metadata'], JSON_THROW_ON_ERROR);
        }
        if (array_key_exists('status', $data) && $data['status'] !== $currentStatus) {
            $patch['status'] = $data['status'];
            $patch['publishedAt'] = $data['status'] === 'published' ? $updatedAt : null;
        }
        $tags = null;
        if (array_key_exists('tagList', $data)) {
            /** @var list<string> $rawTags */
            $rawTags = is_array($data['tagList']) ? $data['tagList'] : [];
            $tags = self::cleanTags($rawTags);
            $patch['tagList'] = json_encode($tags, JSON_THROW_ON_ERROR);
        }

        $result = $this->store()->updateById(self::ARTICLES_TABLE, (string) $row['id'], $patch);
        if ($tags !== null) {
            $this->writeTags((string) $row['id'], $tags);
        }
        $updated = $result['data'] ?? array_merge($row, $patch);
        $hydrated = $this->hydrateArticles([$updated], $userId);

        return ['status' => 'ok', 'article' => $hydrated[0]];
    }

    /**
     * @return array{status:'ok',article:true}|array{status:'not_found'}|array{status:'forbidden'}
     */
    public function deleteArticle(string $slug, string $userId): array
    {
        $row = $this->findArticleRow($slug);
        if ($row === null) {
            return ['status' => 'not_found'];
        }
        if ((string) $row['authorId'] !== $userId) {
            return ($row['status'] ?? 'published') === 'draft' ? ['status' => 'not_found'] : ['status' => 'forbidden'];
        }

        $store = $this->store();
        $id = (string) $row['id'];
        $store->deleteMany(self::ARTICLE_TAGS_TABLE, [['field' => 'articleId', 'operator' => '=', 'value' => $id]]);
        foreach (['comments', self::REACTIONS_TABLE] as $optionalTable) {
            try {
                $store->deleteMany($optionalTable, [
                    ['field' => 'resourceType', 'operator' => '=', 'value' => self::ARTICLE_RESOURCE_TYPE],
                    ['field' => 'resourceId', 'operator' => '=', 'value' => $id],
                ]);
            } catch (Throwable) {
                // Optional table not installed.
            }
        }
        $store->deleteById(self::ARTICLES_TABLE, $id);

        return ['status' => 'ok', 'article' => true];
    }

    /** @return array<string,mixed>|null */
    public function setFavorite(string $slug, string $userId, bool $favorite): ?array
    {
        $row = $this->findArticleRow($slug);
        if ($row === null || ($row['status'] ?? 'published') === 'draft') {
            return null;
        }
        $store = $this->store();
        $where = [
            ['field' => 'resourceType', 'operator' => '=', 'value' => self::ARTICLE_RESOURCE_TYPE],
            ['field' => 'resourceId', 'operator' => '=', 'value' => (string) $row['id']],
            ['field' => 'userId', 'operator' => '=', 'value' => $userId],
            ['field' => 'type', 'operator' => '=', 'value' => self::FAVORITE_REACTION],
        ];
        if ($favorite) {
            $existing = $store->findOne(self::REACTIONS_TABLE, $where);
            if ($existing === null) {
                $store->create(self::REACTIONS_TABLE, [
                    'resourceType' => self::ARTICLE_RESOURCE_TYPE,
                    'resourceId' => (string) $row['id'],
                    'userId' => $userId,
                    'type' => self::FAVORITE_REACTION,
                ]);
            }
        } else {
            $store->deleteMany(self::REACTIONS_TABLE, $where);
        }
        $hydrated = $this->hydrateArticles([$row], $userId);

        return $hydrated[0];
    }

    /** @return list<array{tag:string,count:int}> */
    public function allTags(): array
    {
        return $this->countTagRows();
    }

    /** @return list<array{tag:string,count:int}> */
    public function popularTags(int $limit = 20): array
    {
        return array_slice($this->countTagRows(), 0, max(1, $limit));
    }

    /**
     * Parent-resource access policy for polymorphic attachments (comments, reactions).
     *
     * @param  array{resourceType?:string,resourceId:string,action:string,viewerId?:?string}  $context
     */
    public function checkArticleResourceAccess(array $context): bool
    {
        $resourceId = $context['resourceId'];
        $byId = preg_match('/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i', $resourceId) === 1
            ? $this->store()->findById(self::ARTICLES_TABLE, $resourceId)
            : null;
        $row = $byId ?? $this->findArticleRow($resourceId);
        if ($row === null) {
            return false;
        }
        $action = $context['action'];
        $viewerId = $context['viewerId'] ?? null;
        $isDraft = ($row['status'] ?? 'published') === 'draft';
        if ($action === 'create') {
            return ! $isDraft;
        }
        if ($action === 'moderate') {
            return is_string($viewerId) && $viewerId !== '' && (string) $row['authorId'] === $viewerId;
        }

        return ! $isDraft || (is_string($viewerId) && $viewerId !== '' && (string) $row['authorId'] === $viewerId);
    }

    /**
     * @param  list<array<string,mixed>>  $rows
     * @return list<array<string,mixed>>
     */
    public function hydrateArticles(array $rows, ?string $viewerId = null): array
    {
        if ($rows === []) {
            return [];
        }
        $ids = array_map(static fn (array $r): string => (string) $r['id'], $rows);
        $favorites = [];
        try {
            $favorites = $this->store()->findMany(self::REACTIONS_TABLE, [
                'where' => [
                    ['field' => 'resourceType', 'operator' => '=', 'value' => self::ARTICLE_RESOURCE_TYPE],
                    ['field' => 'type', 'operator' => '=', 'value' => self::FAVORITE_REACTION],
                    ['field' => 'resourceId', 'operator' => 'in', 'value' => $ids],
                ],
                'select' => ['resourceId', 'userId'],
            ]);
        } catch (Throwable) {
            $favorites = [];
        }

        $counts = [];
        $mine = [];
        foreach ($favorites as $f) {
            $rid = (string) $f['resourceId'];
            $counts[$rid] = ($counts[$rid] ?? 0) + 1;
            if ($viewerId !== null && $viewerId !== '' && (string) $f['userId'] === $viewerId) {
                $mine[$rid] = true;
            }
        }

        $out = [];
        foreach ($rows as $row) {
            $id = (string) $row['id'];
            $status = ($row['status'] ?? 'published') === 'draft' ? 'draft' : 'published';
            $publishedAt = $status === 'published' ? (isset($row['publishedAt']) ? (string) $row['publishedAt'] : (string) $row['createdAt']) : null;
            $metadata = self::parseMetadata($row['metadata'] ?? null);
            $item = [
                'id' => $id,
                'slug' => (string) $row['slug'],
                'title' => (string) $row['title'],
                'description' => isset($row['description']) ? (string) $row['description'] : '',
                'body' => (string) $row['body'],
                'tagList' => self::parseTags((string) ($row['tagList'] ?? '[]')),
                'authorId' => (string) $row['authorId'],
                'status' => $status,
                'publishedAt' => $publishedAt,
                'createdAt' => (string) $row['createdAt'],
                'updatedAt' => (string) $row['updatedAt'],
                'favoritesCount' => $counts[$id] ?? 0,
                'favorited' => isset($mine[$id]),
            ];
            if ($metadata !== null) {
                $item['metadata'] = $metadata;
            }
            $out[] = $item;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function dispatch(string $method, string $path, array $body = [], array $query = [], ?string $userId = null): array
    {
        $upper = strtoupper($method);
        $trimmed = rtrim($path, '/');

        if ($upper === 'POST' && $trimmed === '/articles') {
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            $validated = $this->validateCreateInput($body, false);
            if ($validated['issues'] !== []) {
                return ['status' => 400, 'body' => ['error' => self::formatIssues($validated['issues']), 'errorKey' => 'article.error.validationFailed']];
            }

            try {
                return ['status' => 201, 'body' => $this->createArticle($userId, $validated['data'])];
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error('Failed to create article', ['userId' => $userId, 'error' => $error]);

                return $this->failed('article.error.createFailed', 'Failed to create article');
            }
        }

        if ($upper === 'GET' && $trimmed === '/articles') {
            $rawStatus = self::queryString($query['status'] ?? null);
            $status = null;
            if ($rawStatus !== null) {
                if (! in_array($rawStatus, ['draft', 'published', 'all'], true)) {
                    return [
                        'status' => 400,
                        'body' => [
                            'error' => ': Invalid option: expected one of "draft"|"published"|"all"',
                            'errorKey' => 'article.error.validationFailed',
                        ],
                    ];
                }
                $status = $rawStatus;
            }

            try {
                $opts = [
                    'tag' => self::queryString($query['tag'] ?? null),
                    'authorId' => self::queryString($query['authorId'] ?? null) ?? self::queryString($query['author'] ?? null),
                    'favoritedBy' => self::queryString($query['favoritedBy'] ?? null),
                    'limit' => self::queryInt($query['limit'] ?? null),
                    'offset' => self::queryInt($query['offset'] ?? null),
                    'viewerId' => $userId,
                ];
                if ($status !== null) {
                    $opts['status'] = $status;
                }
                $q = self::queryString($query['q'] ?? null);
                if ($q !== null) {
                    $opts['q'] = $q;
                }

                return ['status' => 200, 'body' => $this->listArticles($opts)];
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error('Failed to list articles', ['error' => $error]);

                return $this->failed('article.error.listFailed', 'Failed to list articles');
            }
        }

        if ($upper === 'GET' && $trimmed === '/articles/feed') {
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }

            try {
                return [
                    'status' => 200,
                    'body' => $this->getFeed($userId, [
                        'limit' => self::queryInt($query['limit'] ?? null),
                        'offset' => self::queryInt($query['offset'] ?? null),
                    ]),
                ];
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error('Failed to read the article feed', ['userId' => $userId, 'error' => $error]);

                return $this->failed('article.error.feedFailed', 'Failed to load the feed');
            }
        }

        if ($upper === 'GET' && $trimmed === '/articles/tags') {
            try {
                $limit = self::queryInt($query['limit'] ?? null);

                return ['status' => 200, 'body' => $limit === null ? $this->allTags() : $this->popularTags($limit)];
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error('Failed to list article tags', ['error' => $error]);

                return $this->failed('article.error.tagsFailed', 'Failed to list tags');
            }
        }

        if (preg_match('#^/articles/([^/]+)/favorite$#', $trimmed, $m) === 1) {
            if ($upper !== 'POST' && $upper !== 'DELETE') {
                return ['status' => 405, 'body' => ['error' => 'Method not allowed']];
            }
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            $slug = rawurldecode($m[1]);

            try {
                $article = $this->setFavorite($slug, $userId, $upper === 'POST');
                if ($article === null) {
                    return $this->notFound();
                }

                return ['status' => 200, 'body' => $article];
            } catch (Throwable $error) {
                $this->bonds->getLogger()->error('Failed to change an article favorite', ['slug' => $slug, 'userId' => $userId, 'error' => $error]);

                return $this->failed('article.error.favoriteFailed', 'Failed to update the favorite');
            }
        }

        if (preg_match('#^/articles/([^/]+)$#', $trimmed, $m) === 1) {
            $slug = rawurldecode($m[1]);
            if ($upper === 'GET') {
                try {
                    $article = $this->getArticleBySlug($slug, $userId);

                    return $article !== null ? ['status' => 200, 'body' => $article] : $this->notFound();
                } catch (Throwable $error) {
                    $this->bonds->getLogger()->error('Failed to read article', ['slug' => $slug, 'error' => $error]);

                    return $this->failed('article.error.readFailed', 'Failed to load the article');
                }
            }
            if ($upper === 'PUT') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $validated = $this->validateUpdateInput($body, false);
                if ($validated['issues'] !== []) {
                    return ['status' => 400, 'body' => ['error' => self::formatIssues($validated['issues']), 'errorKey' => 'article.error.validationFailed']];
                }

                try {
                    $result = $this->updateArticle($slug, $userId, $validated['data']);
                    if ($result['status'] === 'not_found') {
                        return $this->notFound();
                    }
                    if ($result['status'] === 'forbidden') {
                        return $this->forbidden();
                    }

                    return ['status' => 200, 'body' => $result['article']];
                } catch (Throwable $error) {
                    $this->bonds->getLogger()->error('Failed to update article', ['slug' => $slug, 'userId' => $userId, 'error' => $error]);

                    return $this->failed('article.error.updateFailed', 'Failed to update article');
                }
            }
            if ($upper === 'DELETE') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }

                try {
                    $result = $this->deleteArticle($slug, $userId);
                    if ($result['status'] === 'not_found') {
                        return $this->notFound();
                    }
                    if ($result['status'] === 'forbidden') {
                        return $this->forbidden();
                    }

                    return ['status' => 204, 'body' => null];
                } catch (Throwable $error) {
                    $this->bonds->getLogger()->error('Failed to delete article', ['slug' => $slug, 'userId' => $userId, 'error' => $error]);

                    return $this->failed('article.error.deleteFailed', 'Failed to delete article');
                }
            }
        }

        return ['status' => 404, 'body' => ['error' => 'Not found.', 'errorKey' => 'resource.error.notFound']];
    }

    public function handle(Request $request): Response
    {
        $body = [];
        $content = $request->getContent();
        if ($content !== '') {
            $decoded = json_decode($content, true);
            if (is_array($decoded)) {
                $body = $decoded;
            }
        }
        $userId = $request->attributes->get('userId');
        $result = $this->dispatch(
            $request->method(),
            $request->getPathInfo(),
            $body,
            $request->query->all(),
            is_string($userId) && $userId !== '' ? $userId : null,
        );
        if ($result['status'] === 204) {
            return new Response('', 204);
        }

        return new JsonResponse($result['body'], $result['status']);
    }

    /**
     * @param  array<string,mixed>  $options
     * @param  list<array<string,mixed>>  $baseWhere
     * @return list<string>|null
     */
    private function filteredIds(array $options, array $baseWhere): ?array
    {
        $ids = null;
        $store = $this->store();

        if (isset($options['tag']) && is_string($options['tag']) && $options['tag'] !== '') {
            $rows = $store->findMany(self::ARTICLE_TAGS_TABLE, [
                'where' => [['field' => 'tag', 'operator' => '=', 'value' => $options['tag']]],
                'orderBy' => [
                    ['field' => 'position', 'direction' => 'asc'],
                    ['field' => 'tag', 'direction' => 'asc'],
                ],
                'select' => ['articleId'],
            ]);
            $ids = array_map(static fn (array $r): string => (string) $r['articleId'], $rows);
        }

        if (isset($options['favoritedBy']) && is_string($options['favoritedBy']) && $options['favoritedBy'] !== '') {
            try {
                $rows = $store->findMany(self::REACTIONS_TABLE, [
                    'where' => [
                        ['field' => 'resourceType', 'operator' => '=', 'value' => self::ARTICLE_RESOURCE_TYPE],
                        ['field' => 'type', 'operator' => '=', 'value' => self::FAVORITE_REACTION],
                        ['field' => 'userId', 'operator' => '=', 'value' => $options['favoritedBy']],
                    ],
                    'select' => ['resourceId'],
                ]);
            } catch (Throwable) {
                $rows = [];
            }
            $favMap = [];
            foreach ($rows as $r) {
                $favMap[(string) $r['resourceId']] = true;
            }
            $ids = $ids === null
                ? array_keys($favMap)
                : array_values(array_filter($ids, static fn (string $id): bool => isset($favMap[$id])));
        }

        $search = isset($options['q']) && is_string($options['q']) ? trim($options['q']) : '';
        if ($search !== '') {
            $matched = [];
            foreach (['title', 'description', 'body', 'tagList'] as $field) {
                foreach ($this->findAllArticleIds([...$baseWhere, ['field' => $field, 'operator' => 'ilike', 'value' => $search]]) as $id) {
                    $matched[$id] = true;
                }
            }
            $ids = $ids === null
                ? array_keys($matched)
                : array_values(array_filter($ids, static fn (string $id): bool => isset($matched[$id])));
        }

        return $ids;
    }

    /**
     * @param  list<array<string,mixed>>  $where
     * @return list<string>
     */
    private function findAllArticleIds(array $where): array
    {
        $ids = [];
        $pageSize = 1000;
        for ($offset = 0; ;) {
            $rows = $this->store()->findMany(self::ARTICLES_TABLE, [
                'where' => $where,
                'orderBy' => [['field' => 'id', 'direction' => 'asc']],
                'select' => ['id'],
                'limit' => $pageSize,
                'offset' => $offset,
            ]);
            foreach ($rows as $row) {
                $ids[] = (string) $row['id'];
            }
            if (count($rows) < $pageSize) {
                break;
            }
            $offset += count($rows);
        }

        return $ids;
    }

    /** @param list<string> $tags */
    private function writeTags(string $articleId, array $tags): void
    {
        $store = $this->store();
        $store->deleteMany(self::ARTICLE_TAGS_TABLE, [['field' => 'articleId', 'operator' => '=', 'value' => $articleId]]);
        foreach ($tags as $position => $tag) {
            $store->create(self::ARTICLE_TAGS_TABLE, [
                'articleId' => $articleId,
                'tag' => $tag,
                'position' => $position,
            ]);
        }
    }

    /** @return list<array{tag:string,count:int}> */
    private function countTagRows(): array
    {
        $draftIds = array_flip($this->findAllArticleIds([['field' => 'status', 'operator' => '=', 'value' => 'draft']]));
        $counts = [];
        $pageSize = 1000;
        for ($offset = 0; ;) {
            $rows = $this->store()->findMany(self::ARTICLE_TAGS_TABLE, [
                'orderBy' => [['field' => 'id', 'direction' => 'asc']],
                'select' => ['articleId', 'tag'],
                'limit' => $pageSize,
                'offset' => $offset,
            ]);
            foreach ($rows as $row) {
                if (isset($draftIds[(string) $row['articleId']])) {
                    continue;
                }
                $tag = (string) $row['tag'];
                $counts[$tag] = ($counts[$tag] ?? 0) + 1;
            }
            if (count($rows) < $pageSize) {
                break;
            }
            $offset += count($rows);
        }

        $list = [];
        foreach ($counts as $tag => $n) {
            $list[] = ['tag' => $tag, 'count' => $n];
        }
        usort($list, static fn (array $a, array $b): int => ($b['count'] <=> $a['count']) ?: strcmp($a['tag'], $b['tag']));

        return $list;
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array{data:array<string,mixed>,issues:list<array{path:string,message:string}>}
     */
    private function validateCreateInput(array $input, bool $serviceMode): array
    {
        $issues = [];
        $data = [];

        $title = $input['title'] ?? null;
        if (! is_string($title)) {
            $issues[] = ['path' => 'title', 'message' => 'Invalid input: expected string'];
        } else {
            $trimmed = trim($title);
            if ($trimmed === '') {
                $issues[] = ['path' => 'title', 'message' => 'Too small: expected string to have >=1 characters'];
            } elseif (mb_strlen($trimmed, 'UTF-8') > 300) {
                $issues[] = ['path' => 'title', 'message' => 'Too big: expected string to have <=300 characters'];
            } else {
                $data['title'] = $trimmed;
            }
        }

        if (array_key_exists('description', $input) && $input['description'] !== null) {
            if (! is_string($input['description'])) {
                $issues[] = ['path' => 'description', 'message' => 'Invalid input: expected string'];
            } elseif (mb_strlen($input['description'], 'UTF-8') > 1000) {
                $issues[] = ['path' => 'description', 'message' => 'Too big: expected string to have <=1000 characters'];
            } else {
                $data['description'] = $input['description'];
            }
        }

        $body = $input['body'] ?? null;
        if (! is_string($body)) {
            $issues[] = ['path' => 'body', 'message' => 'Invalid input: expected string'];
        } else {
            $trimmed = trim($body);
            if ($trimmed === '') {
                $issues[] = ['path' => 'body', 'message' => 'Too small: expected string to have >=1 characters'];
            } elseif (mb_strlen($trimmed, 'UTF-8') > 200000) {
                $issues[] = ['path' => 'body', 'message' => 'Too big: expected string to have <=200000 characters'];
            } else {
                $data['body'] = $trimmed;
            }
        }

        $this->validateCommonFields($input, $serviceMode, $data, $issues);

        return ['data' => $data, 'issues' => $issues];
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array{data:array<string,mixed>,issues:list<array{path:string,message:string}>}
     */
    private function validateUpdateInput(array $input, bool $serviceMode): array
    {
        $issues = [];
        $data = [];

        if (array_key_exists('title', $input)) {
            if (! is_string($input['title'])) {
                $issues[] = ['path' => 'title', 'message' => 'Invalid input: expected string'];
            } else {
                $trimmed = trim($input['title']);
                if ($trimmed === '') {
                    $issues[] = ['path' => 'title', 'message' => 'Too small: expected string to have >=1 characters'];
                } elseif (mb_strlen($trimmed, 'UTF-8') > 300) {
                    $issues[] = ['path' => 'title', 'message' => 'Too big: expected string to have <=300 characters'];
                } else {
                    $data['title'] = $trimmed;
                }
            }
        }

        if (array_key_exists('description', $input)) {
            if (! is_string($input['description'])) {
                $issues[] = ['path' => 'description', 'message' => 'Invalid input: expected string'];
            } elseif (mb_strlen($input['description'], 'UTF-8') > 1000) {
                $issues[] = ['path' => 'description', 'message' => 'Too big: expected string to have <=1000 characters'];
            } else {
                $data['description'] = $input['description'];
            }
        }

        if (array_key_exists('body', $input)) {
            if (! is_string($input['body'])) {
                $issues[] = ['path' => 'body', 'message' => 'Invalid input: expected string'];
            } else {
                $trimmed = trim($input['body']);
                if ($trimmed === '') {
                    $issues[] = ['path' => 'body', 'message' => 'Too small: expected string to have >=1 characters'];
                } elseif (mb_strlen($trimmed, 'UTF-8') > 200000) {
                    $issues[] = ['path' => 'body', 'message' => 'Too big: expected string to have <=200000 characters'];
                } else {
                    $data['body'] = $trimmed;
                }
            }
        }

        if (array_key_exists('preserveSlug', $input)) {
            $ps = $input['preserveSlug'];
            if (! is_bool($ps) && $ps !== 'published') {
                $issues[] = ['path' => 'preserveSlug', 'message' => 'Invalid input'];
            } else {
                $data['preserveSlug'] = $ps;
            }
        }

        $this->validateCommonFields($input, $serviceMode, $data, $issues);

        return ['data' => $data, 'issues' => $issues];
    }

    /**
     * @param  array<string,mixed>  $input
     * @param  array<string,mixed>  $data
     * @param  list<array{path:string,message:string}>  $issues
     */
    private function validateCommonFields(array $input, bool $serviceMode, array &$data, array &$issues): void
    {
        if (array_key_exists('tagList', $input)) {
            $tl = $input['tagList'];
            if (! is_array($tl) || ! array_is_list($tl)) {
                $issues[] = ['path' => 'tagList', 'message' => 'Invalid input: expected array'];
            } elseif (! $serviceMode && count($tl) > 20) {
                $issues[] = ['path' => 'tagList', 'message' => 'Too big: expected array to have <=20 items'];
            } else {
                $clean = [];
                foreach ($tl as $idx => $tag) {
                    if (! is_string($tag)) {
                        $issues[] = ['path' => "tagList.{$idx}", 'message' => 'Invalid input: expected string'];

                        continue;
                    }
                    if (! $serviceMode) {
                        $trimmed = trim($tag);
                        if ($trimmed === '') {
                            $issues[] = ['path' => "tagList.{$idx}", 'message' => 'Too small: expected string to have >=1 characters'];
                        } elseif (mb_strlen($trimmed, 'UTF-8') > 50) {
                            $issues[] = ['path' => "tagList.{$idx}", 'message' => 'Too big: expected string to have <=50 characters'];
                        } else {
                            $clean[] = $trimmed;
                        }
                    } else {
                        $clean[] = $tag;
                    }
                }
                $data['tagList'] = $clean;
            }
        }

        if (array_key_exists('status', $input)) {
            if (! in_array($input['status'], ['draft', 'published'], true)) {
                $issues[] = ['path' => 'status', 'message' => 'Invalid option: expected one of "draft"|"published"'];
            } else {
                $data['status'] = $input['status'];
            }
        }

        if (array_key_exists('metadata', $input)) {
            $meta = $input['metadata'];
            if (! is_array($meta) || ($meta !== [] && array_is_list($meta))) {
                $issues[] = ['path' => 'metadata', 'message' => 'Invalid input: expected record'];
            } else {
                $encoded = json_encode($meta === [] ? (object) [] : $meta, JSON_THROW_ON_ERROR);
                if (strlen($encoded) > 16384) {
                    $issues[] = ['path' => 'metadata', 'message' => 'metadata must be at most 16 KB serialized'];
                } else {
                    $data['metadata'] = $meta;
                }
            }
        }
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function unauthorized(): array
    {
        return [
            'status' => 401,
            'body' => [
                'error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.']),
                'errorKey' => 'resource.error.unauthorized',
            ],
        ];
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function notFound(): array
    {
        return [
            'status' => 404,
            'body' => [
                'error' => $this->i18n->t('article.error.notFound', null, ['defaultValue' => 'Article not found']),
                'errorKey' => 'article.error.notFound',
            ],
        ];
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function forbidden(): array
    {
        return [
            'status' => 403,
            'body' => [
                'error' => $this->i18n->t('article.error.notAuthor', null, ['defaultValue' => 'Only the author can change this article']),
                'errorKey' => 'article.error.notAuthor',
            ],
        ];
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function failed(string $key, string $fallback): array
    {
        return [
            'status' => 500,
            'body' => [
                'error' => $this->i18n->t($key, null, ['defaultValue' => $fallback]),
                'errorKey' => $key,
            ],
        ];
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    private function nextCreatedAt(): string
    {
        $nowMs = (int) floor(microtime(true) * 1000);
        $this->lastCreatedMs = max($nowMs, $this->lastCreatedMs + 1);

        return self::msToIso($this->lastCreatedMs);
    }

    private static function nextUpdatedAt(mixed $previous): string
    {
        $nowMs = (int) floor(microtime(true) * 1000);
        $beforeMs = 0;
        if (is_string($previous) && $previous !== '') {
            try {
                $dt = new DateTimeImmutable($previous, new DateTimeZone('UTC'));
                $beforeMs = ((int) $dt->format('U')) * 1000 + (int) $dt->format('v');
            } catch (Throwable) {
                $beforeMs = 0;
            }
        }

        return self::msToIso(max($nowMs, $beforeMs > 0 ? $beforeMs + 1 : 0));
    }

    private static function msToIso(int $ms): string
    {
        $sec = intdiv($ms, 1000);
        $rem = $ms % 1000;
        $dt = (new DateTimeImmutable('@'.$sec))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').sprintf('.%03dZ', $rem);
    }

    /**
     * @param  array{limit?:?int,offset?:?int}  $options
     * @return array{limit:int,offset:int}
     */
    private static function pageOf(array $options): array
    {
        $limit = min(self::MAX_ARTICLES_PAGE, max(1, $options['limit'] ?? 20));
        $offset = max(0, $options['offset'] ?? 0);

        return ['limit' => $limit, 'offset' => $offset];
    }

    /**
     * @param  list<string>|null  $tags
     * @return list<string>
     */
    private static function cleanTags(?array $tags): array
    {
        $seen = [];
        $out = [];
        foreach ($tags ?? [] as $tag) {
            $trimmed = trim($tag);
            if ($trimmed !== '' && ! isset($seen[$trimmed])) {
                $seen[$trimmed] = true;
                $out[] = $trimmed;
            }
        }

        return $out;
    }

    /** @return list<string> */
    private static function parseTags(string $raw): array
    {
        $decoded = json_decode($raw, true);
        if (! is_array($decoded) || ! array_is_list($decoded)) {
            return [];
        }

        return array_values(array_filter($decoded, is_string(...)));
    }

    /** @return array<string,mixed>|null */
    private static function parseMetadata(mixed $raw): ?array
    {
        if (is_array($raw) && ($raw === [] || ! array_is_list($raw))) {
            return $raw !== [] ? $raw : null;
        }
        if (! is_string($raw) || trim($raw) === '' || $raw === '{}') {
            return null;
        }
        $decoded = json_decode($raw, true);
        if (is_array($decoded) && $decoded !== [] && ! array_is_list($decoded)) {
            return $decoded;
        }

        return null;
    }

    /** @param list<array{path:string,message:string}> $issues */
    private static function formatIssues(array $issues): string
    {
        return implode(', ', array_map(static fn (array $i): string => $i['path'].': '.$i['message'], $issues));
    }

    private static function queryString(mixed $value): ?string
    {
        if (! is_string($value)) {
            return null;
        }
        $trimmed = trim($value);

        return $trimmed === '' ? null : $trimmed;
    }

    private static function queryInt(mixed $value): ?int
    {
        if ($value === null || is_array($value) || is_object($value)) {
            return null;
        }
        $str = (string) $value;
        if (preg_match('/^\s*([+-]?\d+)/', $str, $m) === 1) {
            return (int) $m[1];
        }

        return null;
    }
}
