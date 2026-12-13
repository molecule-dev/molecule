<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Database\Connection;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use Molecule\Core\I18n;
use Molecule\Utilities\Slug;
use PDO;
use Symfony\Component\HttpFoundation\Response;

/**
 * Forum threads, nested replies, idempotent voting, and HTTP route dispatcher (`@molecule/api-resource-forum-thread`).
 */
final readonly class ForumThreadResource
{
    public const string THREADS_TABLE = 'forum_threads';

    public const string REPLIES_TABLE = 'forum_replies';

    public const string VOTES_TABLE = 'forum_votes';

    /** @var list<string> */
    public const array THREAD_STATUSES = ['open', 'closed', 'locked', 'archived'];

    private Database $database;

    private I18n $i18n;

    /** @var Closure(string):bool */
    private Closure $isModeratorFor;

    /** @param (callable(string):bool)|null $isModeratorFor */
    public function __construct(Bonds $bonds, ?callable $isModeratorFor = null, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
        $this->isModeratorFor = $isModeratorFor !== null
            ? $isModeratorFor(...)
            : static fn (string $userId): bool => false;
    }

    public static function schemaSql(): string
    {
        return <<<'SQL'
CREATE TABLE IF NOT EXISTS "forum_threads" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "author_id" TEXT NOT NULL,
  "category_id" TEXT,
  "title" VARCHAR(255) NOT NULL,
  "body" TEXT NOT NULL,
  "slug" VARCHAR(120) NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'open' CHECK ("status" IN ('open', 'closed', 'locked', 'archived')),
  "is_pinned" INTEGER NOT NULL DEFAULT 0,
  "vote_score" INTEGER NOT NULL DEFAULT 0,
  "reply_count" INTEGER NOT NULL DEFAULT 0 CHECK ("reply_count" >= 0),
  "view_count" INTEGER NOT NULL DEFAULT 0 CHECK ("view_count" >= 0),
  "last_activity_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "forum_threads_author_id_index" ON "forum_threads" ("author_id");
CREATE INDEX IF NOT EXISTS "forum_threads_category_id_index" ON "forum_threads" ("category_id");
CREATE INDEX IF NOT EXISTS "forum_threads_status_index" ON "forum_threads" ("status");
CREATE INDEX IF NOT EXISTS "forum_threads_last_activity_index" ON "forum_threads" ("last_activity_at" DESC);
CREATE INDEX IF NOT EXISTS "forum_threads_vote_score_index" ON "forum_threads" ("vote_score" DESC);

CREATE TABLE IF NOT EXISTS "forum_replies" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "thread_id" TEXT NOT NULL REFERENCES "forum_threads"("id") ON DELETE CASCADE,
  "parent_reply_id" TEXT REFERENCES "forum_replies"("id") ON DELETE CASCADE,
  "author_id" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "vote_score" INTEGER NOT NULL DEFAULT 0,
  "is_deleted" INTEGER NOT NULL DEFAULT 0,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "forum_replies_thread_created_index" ON "forum_replies" ("thread_id", "created_at");
CREATE INDEX IF NOT EXISTS "forum_replies_parent_reply_id_index" ON "forum_replies" ("parent_reply_id");

CREATE TABLE IF NOT EXISTS "forum_votes" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "user_id" TEXT NOT NULL,
  "target_type" VARCHAR(20) NOT NULL CHECK ("target_type" IN ('thread', 'reply')),
  "target_id" TEXT NOT NULL,
  "value" INTEGER NOT NULL CHECK ("value" IN (-1, 1)),
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("user_id", "target_type", "target_id")
);
CREATE INDEX IF NOT EXISTS "forum_votes_target_index" ON "forum_votes" ("target_type", "target_id");
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /**
     * @param  array{category_id?:?string,status?:?string,sort?:?string,page?:?int,limit?:?int}  $opts
     * @return array{data:list<array<string,mixed>>,total:int}
     */
    public function listThreads(array $opts = []): array
    {
        $page = $opts['page'] ?? 1;
        $limit = $opts['limit'] ?? 25;
        $where = [];
        if (isset($opts['category_id']) && $opts['category_id'] !== '') {
            $where[] = ['field' => 'category_id', 'operator' => '=', 'value' => $opts['category_id']];
        }
        if (isset($opts['status']) && $opts['status'] !== '') {
            $where[] = ['field' => 'status', 'operator' => '=', 'value' => $opts['status']];
        }

        $sort = $opts['sort'] ?? 'recent';
        $orderBy = match ($sort) {
            'top' => [['field' => 'vote_score', 'direction' => 'desc']],
            'pinned' => [
                ['field' => 'is_pinned', 'direction' => 'desc'],
                ['field' => 'last_activity_at', 'direction' => 'desc'],
            ],
            default => [['field' => 'last_activity_at', 'direction' => 'desc']],
        };

        $offset = ($page - 1) * $limit;
        $store = $this->store();
        $rows = $store->findMany(self::THREADS_TABLE, [
            'where' => $where,
            'orderBy' => $orderBy,
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::THREADS_TABLE, $where);

        return [
            'data' => array_map(self::normalizeThread(...), $rows),
            'total' => $total,
        ];
    }

    /** @return array<string,mixed>|null */
    public function getThread(string $threadId): ?array
    {
        $row = $this->store()->findById(self::THREADS_TABLE, $threadId);

        return $row !== null ? self::normalizeThread($row) : null;
    }

    /**
     * @param  array{title:string,body:string,category_id?:?string}  $data
     * @return array<string,mixed>
     */
    public function createThread(string $authorId, array $data): array
    {
        $now = self::isoNow();
        $slug = Slug::slugify($data['title'], ['maxLength' => 120]);
        $result = $this->store()->create(self::THREADS_TABLE, [
            'author_id' => $authorId,
            'category_id' => $data['category_id'] ?? null,
            'title' => $data['title'],
            'body' => $data['body'],
            'slug' => $slug,
            'status' => 'open',
            'is_pinned' => false,
            'vote_score' => 0,
            'reply_count' => 0,
            'view_count' => 0,
            'last_activity_at' => $now,
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        return self::normalizeThread($result['data'] ?? []);
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateThread(string $threadId, string $userId, bool $isModerator, array $patch): ?array
    {
        $thread = $this->getThread($threadId);
        if ($thread === null) {
            return null;
        }
        if ((string) $thread['author_id'] !== $userId && ! $isModerator) {
            return null;
        }
        if ((array_key_exists('is_pinned', $patch) || array_key_exists('status', $patch)) && ! $isModerator) {
            return null;
        }
        if ($patch !== []) {
            $this->store()->updateById(self::THREADS_TABLE, $threadId, $patch);
        }

        return $this->getThread($threadId);
    }

    public function deleteThread(string $threadId, string $userId, bool $isModerator): bool
    {
        $thread = $this->getThread($threadId);
        if ($thread === null) {
            return false;
        }
        if ((string) $thread['author_id'] !== $userId && ! $isModerator) {
            return false;
        }
        $store = $this->store();
        $store->deleteMany(self::REPLIES_TABLE, [['field' => 'thread_id', 'operator' => '=', 'value' => $threadId]]);
        $store->deleteById(self::THREADS_TABLE, $threadId);

        return true;
    }

    public function incrementViewCount(string $threadId): void
    {
        $thread = $this->getThread($threadId);
        if ($thread === null) {
            return;
        }
        $this->store()->updateById(self::THREADS_TABLE, $threadId, [
            'view_count' => (int) ($thread['view_count'] ?? 0) + 1,
        ]);
    }

    /** @return list<array<string,mixed>> */
    public function listReplies(string $threadId): array
    {
        $rows = $this->store()->findMany(self::REPLIES_TABLE, [
            'where' => [['field' => 'thread_id', 'operator' => '=', 'value' => $threadId]],
            'orderBy' => [['field' => 'created_at', 'direction' => 'asc']],
        ]);

        return array_map(self::normalizeReply(...), $rows);
    }

    /**
     * @param  array{body:string,parent_reply_id?:?string}  $data
     * @return array<string,mixed>|null
     */
    public function createReply(string $threadId, string $authorId, array $data): ?array
    {
        $thread = $this->getThread($threadId);
        if ($thread === null || in_array((string) $thread['status'], ['locked', 'archived'], true)) {
            return null;
        }
        $parentId = $data['parent_reply_id'] ?? null;
        if ($parentId !== null && $parentId !== '') {
            $parent = $this->store()->findById(self::REPLIES_TABLE, $parentId);
            if ($parent === null || (string) $parent['thread_id'] !== $threadId) {
                return null;
            }
        }

        $now = self::isoNow();
        $result = $this->store()->create(self::REPLIES_TABLE, [
            'thread_id' => $threadId,
            'parent_reply_id' => $parentId,
            'author_id' => $authorId,
            'body' => $data['body'],
            'vote_score' => 0,
            'is_deleted' => false,
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        $this->store()->updateById(self::THREADS_TABLE, $threadId, [
            'reply_count' => (int) ($thread['reply_count'] ?? 0) + 1,
            'last_activity_at' => $now,
        ]);

        return self::normalizeReply($result['data'] ?? []);
    }

    public function deleteReply(string $replyId, string $userId, bool $isModerator): bool
    {
        $reply = $this->store()->findById(self::REPLIES_TABLE, $replyId);
        if ($reply === null) {
            return false;
        }
        if ((string) $reply['author_id'] !== $userId && ! $isModerator) {
            return false;
        }
        $this->store()->updateById(self::REPLIES_TABLE, $replyId, [
            'is_deleted' => true,
            'body' => '[deleted]',
        ]);

        return true;
    }

    /** @return array{score:int}|null */
    public function castVote(string $userId, string $targetType, string $targetId, int $value): ?array
    {
        $targetTable = $targetType === 'thread' ? self::THREADS_TABLE : self::REPLIES_TABLE;
        $target = $this->store()->findById($targetTable, $targetId);
        if ($target === null) {
            return null;
        }

        $store = $this->store();
        $existing = $store->findOne(self::VOTES_TABLE, [
            ['field' => 'user_id', 'operator' => '=', 'value' => $userId],
            ['field' => 'target_type', 'operator' => '=', 'value' => $targetType],
            ['field' => 'target_id', 'operator' => '=', 'value' => $targetId],
        ]);

        $scoreDelta = 0;
        if ($existing === null) {
            $store->create(self::VOTES_TABLE, [
                'user_id' => $userId,
                'target_type' => $targetType,
                'target_id' => $targetId,
                'value' => $value,
                'created_at' => self::isoNow(),
            ]);
            $scoreDelta = $value;
        } elseif ((int) $existing['value'] !== $value) {
            $store->updateById(self::VOTES_TABLE, (string) $existing['id'], ['value' => $value]);
            $scoreDelta = $value - (int) $existing['value'];
        }

        $newScore = (int) $target['vote_score'] + $scoreDelta;
        if ($scoreDelta !== 0) {
            $store->updateById($targetTable, $targetId, ['vote_score' => $newScore]);
        }

        return ['score' => $newScore];
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function dispatch(string $method, string $path, array $body = [], array $query = [], ?string $userId = null): array
    {
        $upper = strtoupper($method);
        $normalized = '/'.ltrim($path, '/');
        if ($normalized !== '/') {
            $normalized = rtrim($normalized, '/');
        }

        if ($upper === 'GET' && $normalized === '/') {
            $v = self::validateListQuery($query);
            if ($v['errors'] !== []) {
                return self::validationError($v['errors']);
            }

            return ['status' => 200, 'body' => $this->listThreads($v['data'])];
        }

        if ($upper === 'POST' && $normalized === '/') {
            $v = self::validateThreadCreate($body);
            if ($v['errors'] !== []) {
                return self::validationError($v['errors']);
            }
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }

            /** @var array{title:string,body:string,category_id?:?string} $validCreate */
            $validCreate = $v['data'];

            return ['status' => 201, 'body' => $this->createThread($userId, $validCreate)];
        }

        if ($upper === 'DELETE' && preg_match('#^/replies/([^/]+)$#', $normalized, $m) === 1) {
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            $ok = $this->deleteReply(rawurldecode($m[1]), $userId, ($this->isModeratorFor)($userId));
            if (! $ok) {
                return ['status' => 404, 'body' => ['error' => $this->i18n->t('reply.notFound', null, ['defaultValue' => 'Reply not found'])]];
            }

            return ['status' => 204, 'body' => null];
        }

        if ($upper === 'POST' && preg_match('#^/replies/([^/]+)/vote$#', $normalized, $m) === 1) {
            $v = self::validateVote($body);
            if ($v['errors'] !== []) {
                return self::validationError($v['errors']);
            }
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            $result = $this->castVote($userId, 'reply', rawurldecode($m[1]), (int) $v['data']['value']);
            if ($result === null) {
                return ['status' => 404, 'body' => ['error' => $this->i18n->t('reply.notFound', null, ['defaultValue' => 'Reply not found'])]];
            }

            return ['status' => 200, 'body' => $result];
        }

        if ($upper === 'GET' && preg_match('#^/([^/]+)/replies$#', $normalized, $m) === 1) {
            $thread = $this->getThread(rawurldecode($m[1]));
            if ($thread === null) {
                return ['status' => 404, 'body' => ['error' => $this->i18n->t('thread.notFound', null, ['defaultValue' => 'Thread not found'])]];
            }

            return ['status' => 200, 'body' => $this->listReplies((string) $thread['id'])];
        }

        if ($upper === 'POST' && preg_match('#^/([^/]+)/replies$#', $normalized, $m) === 1) {
            $v = self::validateReplyCreate($body);
            if ($v['errors'] !== []) {
                return self::validationError($v['errors']);
            }
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            /** @var array{body:string,parent_reply_id?:?string} $validReply */
            $validReply = $v['data'];
            $reply = $this->createReply(rawurldecode($m[1]), $userId, $validReply);
            if ($reply === null) {
                return ['status' => 400, 'body' => ['error' => $this->i18n->t('thread.locked', null, ['defaultValue' => 'Thread is closed for replies'])]];
            }

            return ['status' => 201, 'body' => $reply];
        }

        if ($upper === 'POST' && preg_match('#^/([^/]+)/vote$#', $normalized, $m) === 1) {
            $v = self::validateVote($body);
            if ($v['errors'] !== []) {
                return self::validationError($v['errors']);
            }
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            $result = $this->castVote($userId, 'thread', rawurldecode($m[1]), (int) $v['data']['value']);
            if ($result === null) {
                return ['status' => 404, 'body' => ['error' => $this->i18n->t('thread.notFound', null, ['defaultValue' => 'Thread not found'])]];
            }

            return ['status' => 200, 'body' => $result];
        }

        if (preg_match('#^/([^/]+)$#', $normalized, $m) === 1) {
            $id = rawurldecode($m[1]);
            if ($upper === 'GET') {
                $thread = $this->getThread($id);
                if ($thread === null) {
                    return ['status' => 404, 'body' => ['error' => $this->i18n->t('thread.notFound', null, ['defaultValue' => 'Thread not found'])]];
                }
                $this->incrementViewCount((string) $thread['id']);

                return ['status' => 200, 'body' => $thread];
            }
            if ($upper === 'PUT') {
                $v = self::validateThreadUpdate($body);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $thread = $this->updateThread($id, $userId, ($this->isModeratorFor)($userId), $v['data']);
                if ($thread === null) {
                    return ['status' => 404, 'body' => ['error' => $this->i18n->t('thread.notFound', null, ['defaultValue' => 'Thread not found'])]];
                }

                return ['status' => 200, 'body' => $thread];
            }
            if ($upper === 'DELETE') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $ok = $this->deleteThread($id, $userId, ($this->isModeratorFor)($userId));
                if (! $ok) {
                    return ['status' => 404, 'body' => ['error' => $this->i18n->t('thread.notFound', null, ['defaultValue' => 'Thread not found'])]];
                }

                return ['status' => 204, 'body' => null];
            }
        }

        return ['status' => 404, 'body' => ['error' => 'Not found.']];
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

    /** @return array{status:int,body:array{error:string}} */
    private function unauthorized(): array
    {
        return [
            'status' => 401,
            'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])],
        ];
    }

    /**
     * @param  list<array{field:string,message:string,code:string}>  $errors
     * @return array{status:int,body:array{error:string,errors:list<array{field:string,message:string,code:string}>}}
     */
    private static function validationError(array $errors): array
    {
        return [
            'status' => 400,
            'body' => [
                'error' => 'Validation failed',
                'errors' => $errors,
            ],
        ];
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{data:array{category_id?:?string,status?:?string,sort?:?string,page:int,limit:int},errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateListQuery(array $query): array
    {
        $errors = [];
        $data = ['page' => 1, 'limit' => 25];

        if (isset($query['category_id'])) {
            if (! is_string($query['category_id']) || ! self::isUuid($query['category_id'])) {
                $errors[] = ['field' => 'category_id', 'message' => 'Invalid UUID', 'code' => 'invalid_format'];
            } else {
                $data['category_id'] = $query['category_id'];
            }
        }
        if (isset($query['status'])) {
            if (! is_string($query['status']) || ! in_array($query['status'], self::THREAD_STATUSES, true)) {
                $errors[] = ['field' => 'status', 'message' => 'Invalid option', 'code' => 'invalid_value'];
            } else {
                $data['status'] = $query['status'];
            }
        }
        if (isset($query['sort'])) {
            if (! is_string($query['sort']) || ! in_array($query['sort'], ['recent', 'top', 'pinned'], true)) {
                $errors[] = ['field' => 'sort', 'message' => 'Invalid option', 'code' => 'invalid_value'];
            } else {
                $data['sort'] = $query['sort'];
            }
        }
        if (array_key_exists('page', $query)) {
            $page = self::coerceInt($query['page']);
            if ($page === null || $page < 1) {
                $errors[] = ['field' => 'page', 'message' => 'Invalid page', 'code' => 'too_small'];
            } else {
                $data['page'] = $page;
            }
        }
        if (array_key_exists('limit', $query)) {
            $limit = self::coerceInt($query['limit']);
            if ($limit === null || $limit < 1 || $limit > 100) {
                $errors[] = ['field' => 'limit', 'message' => 'Invalid limit', 'code' => 'too_big'];
            } else {
                $data['limit'] = $limit;
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateThreadCreate(array $body): array
    {
        $errors = [];
        $data = [];
        $title = $body['title'] ?? null;
        if (! is_string($title) || $title === '' || mb_strlen($title, 'UTF-8') > 255) {
            $errors[] = ['field' => 'title', 'message' => 'Invalid title', 'code' => 'invalid_type'];
        } else {
            $data['title'] = $title;
        }
        $content = $body['body'] ?? null;
        if (! is_string($content) || $content === '' || mb_strlen($content, 'UTF-8') > 50000) {
            $errors[] = ['field' => 'body', 'message' => 'Invalid body', 'code' => 'invalid_type'];
        } else {
            $data['body'] = $content;
        }
        if (array_key_exists('category_id', $body) && $body['category_id'] !== null) {
            if (! is_string($body['category_id']) || ! self::isUuid($body['category_id'])) {
                $errors[] = ['field' => 'category_id', 'message' => 'Invalid UUID', 'code' => 'invalid_format'];
            } else {
                $data['category_id'] = $body['category_id'];
            }
        } elseif (array_key_exists('category_id', $body)) {
            $data['category_id'] = null;
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateThreadUpdate(array $body): array
    {
        $errors = [];
        $data = [];
        if (array_key_exists('title', $body)) {
            if (! is_string($body['title']) || $body['title'] === '' || mb_strlen($body['title'], 'UTF-8') > 255) {
                $errors[] = ['field' => 'title', 'message' => 'Invalid title', 'code' => 'invalid_type'];
            } else {
                $data['title'] = $body['title'];
            }
        }
        if (array_key_exists('body', $body)) {
            if (! is_string($body['body']) || $body['body'] === '' || mb_strlen($body['body'], 'UTF-8') > 50000) {
                $errors[] = ['field' => 'body', 'message' => 'Invalid body', 'code' => 'invalid_type'];
            } else {
                $data['body'] = $body['body'];
            }
        }
        if (array_key_exists('category_id', $body)) {
            if ($body['category_id'] !== null && (! is_string($body['category_id']) || ! self::isUuid($body['category_id']))) {
                $errors[] = ['field' => 'category_id', 'message' => 'Invalid UUID', 'code' => 'invalid_format'];
            } else {
                $data['category_id'] = $body['category_id'];
            }
        }
        if (array_key_exists('status', $body)) {
            if (! is_string($body['status']) || ! in_array($body['status'], self::THREAD_STATUSES, true)) {
                $errors[] = ['field' => 'status', 'message' => 'Invalid status', 'code' => 'invalid_value'];
            } else {
                $data['status'] = $body['status'];
            }
        }
        if (array_key_exists('is_pinned', $body)) {
            if (! is_bool($body['is_pinned'])) {
                $errors[] = ['field' => 'is_pinned', 'message' => 'Invalid boolean', 'code' => 'invalid_type'];
            } else {
                $data['is_pinned'] = $body['is_pinned'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateReplyCreate(array $body): array
    {
        $errors = [];
        $data = [];
        $content = $body['body'] ?? null;
        if (! is_string($content) || $content === '' || mb_strlen($content, 'UTF-8') > 20000) {
            $errors[] = ['field' => 'body', 'message' => 'Invalid body', 'code' => 'invalid_type'];
        } else {
            $data['body'] = $content;
        }
        if (array_key_exists('parent_reply_id', $body)) {
            if ($body['parent_reply_id'] !== null && (! is_string($body['parent_reply_id']) || ! self::isUuid($body['parent_reply_id']))) {
                $errors[] = ['field' => 'parent_reply_id', 'message' => 'Invalid UUID', 'code' => 'invalid_format'];
            } else {
                $data['parent_reply_id'] = $body['parent_reply_id'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateVote(array $body): array
    {
        $val = $body['value'] ?? null;
        if ($val !== 1 && $val !== -1) {
            return ['data' => [], 'errors' => [['field' => 'value', 'message' => 'Expected 1 or -1', 'code' => 'invalid_union']]];
        }

        return ['data' => ['value' => $val], 'errors' => []];
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeThread(array $row): array
    {
        return [
            'id' => (string) ($row['id'] ?? ''),
            'author_id' => (string) ($row['author_id'] ?? ''),
            'category_id' => isset($row['category_id']) ? (string) $row['category_id'] : null,
            'title' => (string) ($row['title'] ?? ''),
            'body' => (string) ($row['body'] ?? ''),
            'slug' => (string) ($row['slug'] ?? ''),
            'status' => (string) ($row['status'] ?? 'open'),
            'is_pinned' => (bool) ($row['is_pinned'] ?? false),
            'vote_score' => (int) ($row['vote_score'] ?? 0),
            'reply_count' => (int) ($row['reply_count'] ?? 0),
            'view_count' => (int) ($row['view_count'] ?? 0),
            'last_activity_at' => (string) ($row['last_activity_at'] ?? ''),
            'created_at' => (string) ($row['created_at'] ?? ''),
            'updated_at' => (string) ($row['updated_at'] ?? ''),
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeReply(array $row): array
    {
        return [
            'id' => (string) ($row['id'] ?? ''),
            'thread_id' => (string) ($row['thread_id'] ?? ''),
            'parent_reply_id' => isset($row['parent_reply_id']) ? (string) $row['parent_reply_id'] : null,
            'author_id' => (string) ($row['author_id'] ?? ''),
            'body' => (string) ($row['body'] ?? ''),
            'vote_score' => (int) ($row['vote_score'] ?? 0),
            'is_deleted' => (bool) ($row['is_deleted'] ?? false),
            'created_at' => (string) ($row['created_at'] ?? ''),
            'updated_at' => (string) ($row['updated_at'] ?? ''),
        ];
    }

    private static function isUuid(string $value): bool
    {
        return preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $value) === 1;
    }

    private static function coerceInt(mixed $value): ?int
    {
        if (is_int($value)) {
            return $value;
        }
        if (is_string($value) && preg_match('/^\s*-?\d+\s*$/', $value) === 1) {
            return (int) trim($value);
        }

        return null;
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
