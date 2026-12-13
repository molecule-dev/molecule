<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Throwable;

/**
 * Threaded discussion resource with creator-owned threads, messages,
 * close/reopen lifecycle, and read tracking (`@molecule/api-resource-thread`).
 */
final class ThreadResource
{
    public const string THREADS_TABLE = 'threads';

    public const string MESSAGES_TABLE = 'thread_messages';

    public const string READ_STATUS_TABLE = 'thread_read_status';

    private const int MAX_LIST_LIMIT = 500;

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
        $ts = $driver === 'pgsql' ? 'TIMESTAMPTZ' : 'TEXT';
        $boolDefault = $driver === 'pgsql' ? 'BOOLEAN NOT NULL DEFAULT false' : 'INTEGER NOT NULL DEFAULT 0';

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "threads" (
              "id" {$uuid},
              "title" VARCHAR(500) NOT NULL,
              "creatorId" TEXT NOT NULL,
              "resourceType" VARCHAR(255),
              "resourceId" VARCHAR(255),
              "closed" {$boolDefault},
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_threads_creator" ON "threads" ("creatorId")',
            'CREATE INDEX IF NOT EXISTS "idx_threads_resource" ON "threads" ("resourceType", "resourceId")',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "thread_messages" (
              "id" {$uuid},
              "threadId" TEXT NOT NULL REFERENCES "threads"("id") ON DELETE CASCADE,
              "userId" TEXT NOT NULL,
              "body" TEXT NOT NULL,
              "editedAt" {$ts},
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now},
              UNIQUE ("threadId", "id")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_thread_messages_user" ON "thread_messages" ("userId")',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "thread_read_status" (
              "threadId" TEXT NOT NULL,
              "userId" TEXT NOT NULL,
              "lastReadMessageId" TEXT NOT NULL,
              "updatedAt" {$ts} NOT NULL DEFAULT {$now},
              PRIMARY KEY ("threadId", "userId"),
              FOREIGN KEY ("threadId", "lastReadMessageId") REFERENCES "thread_messages" ("threadId", "id") ON DELETE CASCADE
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_thread_read_status_message" ON "thread_read_status" ("threadId", "lastReadMessageId")',
            'CREATE INDEX IF NOT EXISTS "idx_thread_read_status_user" ON "thread_read_status" ("userId")',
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

    /**
     * @param  array{title:string,resourceType?:?string,resourceId?:?string}  $data
     * @return array<string,mixed>
     */
    public function createThread(string $creatorId, array $data): array
    {
        $isPgsql = $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';
        $result = $this->database->getStore()->create(self::THREADS_TABLE, [
            'title' => $data['title'],
            'creatorId' => $creatorId,
            'resourceType' => $data['resourceType'] ?? null,
            'resourceId' => $data['resourceId'] ?? null,
            'closed' => $isPgsql ? false : 0,
        ]);
        /** @var array<string,mixed> $row */
        $row = $result['data'];

        return self::normalizeThread($row);
    }

    /** @return array<string,mixed>|null */
    public function getThreadById(string $threadId): ?array
    {
        $row = $this->database->getStore()->findById(self::THREADS_TABLE, $threadId);

        return $row !== null ? self::normalizeThread($row) : null;
    }

    /**
     * @param  array{limit?:int,offset?:int,resourceType?:?string,resourceId?:?string,closed?:?bool}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function getThreads(string $userId, array $options = []): array
    {
        $limit = $options['limit'] ?? 20;
        $offset = $options['offset'] ?? 0;
        $isPgsql = $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';

        $where = [['field' => 'creatorId', 'operator' => '=', 'value' => $userId]];
        if (isset($options['resourceType'])) {
            $where[] = ['field' => 'resourceType', 'operator' => '=', 'value' => $options['resourceType']];
        }
        if (isset($options['resourceId'])) {
            $where[] = ['field' => 'resourceId', 'operator' => '=', 'value' => $options['resourceId']];
        }
        if (isset($options['closed'])) {
            $where[] = ['field' => 'closed', 'operator' => '=', 'value' => $isPgsql ? $options['closed'] : ($options['closed'] ? 1 : 0)];
        }

        $store = $this->database->getStore();
        $rows = $store->findMany(self::THREADS_TABLE, [
            'where' => $where,
            'orderBy' => [
                ['field' => 'updatedAt', 'direction' => 'desc'],
                ['field' => 'id', 'direction' => 'asc'],
            ],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::THREADS_TABLE, $where);

        return [
            'data' => array_map(self::normalizeThread(...), $rows),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    /**
     * @param  array{title?:string,closed?:bool}  $data
     * @return array<string,mixed>|null
     */
    public function updateThread(string $threadId, string $userId, array $data): ?array
    {
        $store = $this->database->getStore();
        $existing = $store->findById(self::THREADS_TABLE, $threadId);
        if ($existing === null || $existing['creatorId'] !== $userId) {
            return null;
        }

        $isPgsql = $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';
        $updates = ['updatedAt' => self::isoNow()];
        if (array_key_exists('title', $data)) {
            $updates['title'] = $data['title'];
        }
        if (array_key_exists('closed', $data)) {
            $updates['closed'] = $isPgsql ? $data['closed'] : ($data['closed'] ? 1 : 0);
        }

        $result = $store->updateById(self::THREADS_TABLE, $threadId, $updates);

        return is_array($result['data'] ?? null) ? self::normalizeThread($result['data']) : null;
    }

    public function deleteThread(string $threadId, string $userId): bool
    {
        $store = $this->database->getStore();
        $existing = $store->findById(self::THREADS_TABLE, $threadId);
        if ($existing === null || $existing['creatorId'] !== $userId) {
            return false;
        }
        $store->deleteById(self::THREADS_TABLE, $threadId);

        return true;
    }

    /**
     * @param  array{body:string}  $data
     * @return array<string,mixed>|null
     */
    public function addMessage(string $threadId, string $userId, array $data): ?array
    {
        return $this->writeWithThread($threadId, $userId, function () use ($threadId, $userId, $data): ?array {
            $store = $this->database->getStore();
            $thread = $store->findById(self::THREADS_TABLE, $threadId);
            if ($thread === null || (bool) $thread['closed'] || $thread['creatorId'] !== $userId) {
                return null;
            }
            $result = $store->create(self::MESSAGES_TABLE, [
                'threadId' => $threadId,
                'userId' => $userId,
                'body' => $data['body'],
                'editedAt' => null,
            ]);
            $store->updateById(self::THREADS_TABLE, $threadId, ['updatedAt' => self::isoNow()]);

            return is_array($result['data'] ?? null) ? self::normalizeMessage($result['data']) : null;
        });
    }

    /**
     * @param  array{limit?:int,offset?:int}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function getMessages(string $threadId, array $options = []): array
    {
        $limit = $options['limit'] ?? 50;
        $offset = $options['offset'] ?? 0;
        $where = [['field' => 'threadId', 'operator' => '=', 'value' => $threadId]];

        $store = $this->database->getStore();
        $rows = $store->findMany(self::MESSAGES_TABLE, [
            'where' => $where,
            'orderBy' => [
                ['field' => 'createdAt', 'direction' => 'asc'],
                ['field' => 'id', 'direction' => 'asc'],
            ],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::MESSAGES_TABLE, $where);

        return [
            'data' => array_map(self::normalizeMessage(...), $rows),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    /**
     * @param  array{body:string}  $data
     * @return array<string,mixed>|null
     */
    public function updateMessage(string $messageId, string $userId, array $data): ?array
    {
        $store = $this->database->getStore();
        $existing = $store->findById(self::MESSAGES_TABLE, $messageId);
        if ($existing === null || $existing['userId'] !== $userId) {
            return null;
        }
        $now = self::isoNow();
        $result = $store->updateById(self::MESSAGES_TABLE, $messageId, [
            'body' => $data['body'],
            'editedAt' => $now,
            'updatedAt' => $now,
        ]);

        return is_array($result['data'] ?? null) ? self::normalizeMessage($result['data']) : null;
    }

    public function deleteMessage(string $messageId, string $userId): bool
    {
        $store = $this->database->getStore();
        $existing = $store->findById(self::MESSAGES_TABLE, $messageId);
        if ($existing === null || $existing['userId'] !== $userId) {
            return false;
        }
        $store->deleteById(self::MESSAGES_TABLE, $messageId);

        return true;
    }

    public function markRead(string $threadId, string $userId, string $lastReadMessageId): bool
    {
        return $this->writeWithThread($threadId, $userId, function (bool $lockRows) use ($threadId, $userId, $lastReadMessageId): bool {
            $store = $this->database->getStore();
            $thread = $store->findOne(self::THREADS_TABLE, [
                ['field' => 'id', 'operator' => '=', 'value' => $threadId],
                ['field' => 'creatorId', 'operator' => '=', 'value' => $userId],
            ]);
            if ($thread === null) {
                return false;
            }

            if ($lockRows) {
                $found = $this->database->query(
                    'SELECT "id" FROM "thread_messages" WHERE "id" = ? AND "threadId" = ? FOR UPDATE',
                    [$lastReadMessageId, $threadId],
                );
                $message = $found['rows'][0] ?? null;
            } else {
                $message = $store->findOne(self::MESSAGES_TABLE, [
                    ['field' => 'id', 'operator' => '=', 'value' => $lastReadMessageId],
                    ['field' => 'threadId', 'operator' => '=', 'value' => $threadId],
                ]);
            }
            if ($message === null) {
                return false;
            }

            $where = [
                ['field' => 'threadId', 'operator' => '=', 'value' => $threadId],
                ['field' => 'userId', 'operator' => '=', 'value' => $userId],
            ];
            $update = ['lastReadMessageId' => $lastReadMessageId, 'updatedAt' => self::isoNow()];
            $mutation = $store->updateMany(self::READ_STATUS_TABLE, $where, $update);
            if ($mutation['affected'] === 0) {
                $store->create(self::READ_STATUS_TABLE, array_merge(['threadId' => $threadId, 'userId' => $userId], $update));
            }

            return true;
        });
    }

    public function getUnreadCount(string $userId): int
    {
        if ($this->database->hasPool()) {
            $result = $this->database->query(
                'SELECT COUNT(*) AS count FROM "threads" thread '.
                'LEFT JOIN "thread_read_status" status ON status."threadId" = thread."id" AND status."userId" = ? '.
                'LEFT JOIN "thread_messages" last_read ON last_read."threadId" = thread."id" AND last_read."id" = status."lastReadMessageId" '.
                'WHERE thread."creatorId" = ? AND EXISTS ('.
                'SELECT 1 FROM "thread_messages" message WHERE message."threadId" = thread."id" '.
                'AND (last_read."id" IS NULL OR message."createdAt" > last_read."createdAt"))',
                [$userId, $userId],
            );

            return (int) ($result['rows'][0]['count'] ?? 0);
        }

        $store = $this->database->getStore();
        $readStatuses = $store->findMany(self::READ_STATUS_TABLE, [
            'where' => [['field' => 'userId', 'operator' => '=', 'value' => $userId]],
            'limit' => 1000,
        ]);
        $statusByThread = [];
        foreach ($readStatuses as $rs) {
            $statusByThread[(string) $rs['threadId']] = $rs;
        }
        $threads = $store->findMany(self::THREADS_TABLE, [
            'where' => [['field' => 'creatorId', 'operator' => '=', 'value' => $userId]],
            'limit' => 1000,
        ]);
        $unread = 0;
        foreach ($threads as $thread) {
            $tid = (string) $thread['id'];
            $where = [['field' => 'threadId', 'operator' => '=', 'value' => $tid]];
            if (isset($statusByThread[$tid])) {
                $lastMsg = $store->findById(self::MESSAGES_TABLE, (string) $statusByThread[$tid]['lastReadMessageId']);
                if ($lastMsg !== null && $lastMsg['threadId'] === $tid) {
                    $newer = $store->count(self::MESSAGES_TABLE, array_merge($where, [
                        ['field' => 'createdAt', 'operator' => '>', 'value' => $lastMsg['createdAt']],
                    ]));
                    if ($newer > 0) {
                        $unread++;
                    }

                    continue;
                }
            }
            if ($store->count(self::MESSAGES_TABLE, $where) > 0) {
                $unread++;
            }
        }

        return $unread;
    }

    /**
     * Dispatch an HTTP request against the thread routes.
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

        if ($cleanPath === '/threads' && $upper === 'POST') {
            return $this->handleCreate($body, $session);
        }
        if ($cleanPath === '/threads' && $upper === 'GET') {
            return $this->handleList($query, $session);
        }
        if ($cleanPath === '/threads/unread' && $upper === 'GET') {
            return $this->handleUnread($session);
        }
        if (preg_match('#^/threads/messages/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'PUT' => $this->handleUpdateMessage($m[1], $body, $session),
                'DELETE' => $this->handleDeleteMessage($m[1], $session),
                default => $this->error(404, 'resource.error.notFound', 'Not found.'),
            };
        }
        if (preg_match('#^/threads/([^/]+)/messages$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->handleListMessages($m[1], $query, $session),
                'POST' => $this->handleCreateMessage($m[1], $body, $session),
                default => $this->error(404, 'resource.error.notFound', 'Not found.'),
            };
        }
        if (preg_match('#^/threads/([^/]+)/read$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handleMarkRead($m[1], $body, $session);
        }
        if (preg_match('#^/threads/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->handleRead($m[1], $session),
                'PATCH' => $this->handleUpdate($m[1], $body, $session),
                'DELETE' => $this->handleDelete($m[1], $session),
                default => $this->error(404, 'resource.error.notFound', 'Not found.'),
            };
        }

        return $this->error(404, 'resource.error.notFound', 'Not found.');
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreate(array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $title = $body['title'] ?? null;
        if (! is_string($title) || mb_strlen($title) < 1 || mb_strlen($title) > 500) {
            return ['status' => 400, 'body' => ['error' => 'title: Expected string (1..500)', 'errorKey' => 'thread.error.validationFailed']];
        }
        $input = ['title' => $title];
        foreach (['resourceType', 'resourceId'] as $field) {
            if (array_key_exists($field, $body) && $body[$field] !== null) {
                if (! is_string($body[$field]) || mb_strlen($body[$field]) < 1 || mb_strlen($body[$field]) > 255) {
                    return ['status' => 400, 'body' => ['error' => "{$field}: Expected string (1..255)", 'errorKey' => 'thread.error.validationFailed']];
                }
                $input[$field] = $body[$field];
            }
        }

        try {
            return ['status' => 201, 'body' => $this->createThread($userId, $input)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create thread', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'thread.error.createFailed', 'Failed to create thread');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleList(array $query, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $rawLimit = isset($query['limit']) && is_scalar($query['limit']) ? (int) $query['limit'] : 0;
        $limit = min(self::MAX_LIST_LIMIT, max(1, $rawLimit !== 0 ? $rawLimit : 20));
        $offset = isset($query['offset']) && is_scalar($query['offset']) ? max(0, (int) $query['offset']) : 0;
        $closedParam = $query['closed'] ?? null;
        $closed = $closedParam === 'true' || $closedParam === true ? true : ($closedParam === 'false' || $closedParam === false ? false : null);

        try {
            return [
                'status' => 200,
                'body' => $this->getThreads($userId, [
                    'limit' => $limit,
                    'offset' => $offset,
                    'resourceType' => isset($query['resourceType']) && is_string($query['resourceType']) && $query['resourceType'] !== '' ? $query['resourceType'] : null,
                    'resourceId' => isset($query['resourceId']) && is_string($query['resourceId']) && $query['resourceId'] !== '' ? $query['resourceId'] : null,
                    'closed' => $closed,
                ]),
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list threads', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'thread.error.listFailed', 'Failed to list threads');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleRead(string $threadId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $thread = $this->getThreadById($threadId);
            if ($thread === null || $thread['creatorId'] !== $userId) {
                return $this->error(404, 'resource.error.notFound', 'Not found.');
            }

            return ['status' => 200, 'body' => $thread];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read thread', ['threadId' => $threadId, 'error' => $error]);

            return $this->error(500, 'thread.error.readFailed', 'Failed to read thread');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUpdate(string $threadId, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $patch = [];
        if (array_key_exists('title', $body)) {
            if (! is_string($body['title']) || mb_strlen($body['title']) < 1 || mb_strlen($body['title']) > 500) {
                return ['status' => 400, 'body' => ['error' => 'title: Expected string (1..500)', 'errorKey' => 'thread.error.validationFailed']];
            }
            $patch['title'] = $body['title'];
        }
        if (array_key_exists('closed', $body)) {
            if (! is_bool($body['closed'])) {
                return ['status' => 400, 'body' => ['error' => 'closed: Expected boolean', 'errorKey' => 'thread.error.validationFailed']];
            }
            $patch['closed'] = $body['closed'];
        }

        try {
            $updated = $this->updateThread($threadId, $userId, $patch);
            if ($updated === null) {
                return $this->error(404, 'resource.error.notFound', 'Not found.');
            }

            return ['status' => 200, 'body' => $updated];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update thread', ['threadId' => $threadId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'thread.error.updateFailed', 'Failed to update thread');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleDelete(string $threadId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            if (! $this->deleteThread($threadId, $userId)) {
                return $this->error(404, 'resource.error.notFound', 'Not found.');
            }

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete thread', ['threadId' => $threadId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'thread.error.deleteFailed', 'Failed to delete thread');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleListMessages(string $threadId, array $query, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $rawLimit = isset($query['limit']) && is_scalar($query['limit']) ? (int) $query['limit'] : 0;
        $limit = min(self::MAX_LIST_LIMIT, max(1, $rawLimit !== 0 ? $rawLimit : 50));
        $offset = isset($query['offset']) && is_scalar($query['offset']) ? max(0, (int) $query['offset']) : 0;

        try {
            $thread = $this->getThreadById($threadId);
            if ($thread === null || $thread['creatorId'] !== $userId) {
                return $this->error(404, 'resource.error.notFound', 'Not found.');
            }

            return ['status' => 200, 'body' => $this->getMessages($threadId, ['limit' => $limit, 'offset' => $offset])];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list messages', ['threadId' => $threadId, 'error' => $error]);

            return $this->error(500, 'thread.error.messagesFailed', 'Failed to list messages');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreateMessage(string $threadId, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $msgBody = $body['body'] ?? null;
        if (! is_string($msgBody) || mb_strlen($msgBody) < 1 || mb_strlen($msgBody) > 10_000) {
            return ['status' => 400, 'body' => ['error' => 'body: Expected string (1..10000)', 'errorKey' => 'thread.error.validationFailed']];
        }

        try {
            $message = $this->addMessage($threadId, $userId, ['body' => $msgBody]);
            if ($message === null) {
                return $this->error(404, 'thread.error.closedOrNotFound', 'Thread is closed or not found');
            }

            return ['status' => 201, 'body' => $message];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create message', ['threadId' => $threadId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'thread.error.messageFailed', 'Failed to create message');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUpdateMessage(string $messageId, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $msgBody = $body['body'] ?? null;
        if (! is_string($msgBody) || mb_strlen($msgBody) < 1 || mb_strlen($msgBody) > 10_000) {
            return ['status' => 400, 'body' => ['error' => 'body: Expected string (1..10000)', 'errorKey' => 'thread.error.validationFailed']];
        }

        try {
            $message = $this->updateMessage($messageId, $userId, ['body' => $msgBody]);
            if ($message === null) {
                return $this->error(404, 'resource.error.notFound', 'Not found.');
            }

            return ['status' => 200, 'body' => $message];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update message', ['messageId' => $messageId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'thread.error.updateMessageFailed', 'Failed to update message');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleDeleteMessage(string $messageId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            if (! $this->deleteMessage($messageId, $userId)) {
                return $this->error(404, 'resource.error.notFound', 'Not found.');
            }

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete message', ['messageId' => $messageId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'thread.error.deleteMessageFailed', 'Failed to delete message');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleMarkRead(string $threadId, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $lastReadMessageId = $body['lastReadMessageId'] ?? null;
        if (! is_string($lastReadMessageId) || $lastReadMessageId === '') {
            return $this->error(400, 'thread.error.missingMessageId', 'Message ID is required');
        }

        try {
            if (! $this->markRead($threadId, $userId, $lastReadMessageId)) {
                return $this->error(404, 'resource.error.notFound', 'Not found.');
            }

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to mark thread as read', ['threadId' => $threadId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'thread.error.markReadFailed', 'Failed to mark thread as read');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUnread(?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            return ['status' => 200, 'body' => ['count' => $this->getUnreadCount($userId)]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get unread count', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'thread.error.unreadFailed', 'Failed to get unread count');
        }
    }

    /**
     * @template T
     *
     * @param  Closure(bool):T  $work
     * @return T
     */
    private function writeWithThread(string $threadId, string $userId, Closure $work): mixed
    {
        if (! $this->database->hasPool()) {
            return $work(false);
        }
        $pool = $this->database->getPool();
        $rowLocks = $pool->getDriverName() === 'pgsql';

        return $pool->transaction(function () use ($rowLocks, $threadId, $userId, $work): mixed {
            if ($rowLocks) {
                $this->database->query(
                    'SELECT "id" FROM "threads" WHERE "id" = ? AND "creatorId" = ? FOR UPDATE',
                    [$threadId, $userId],
                );
            } else {
                $this->database->query('UPDATE "threads" SET "updatedAt" = "updatedAt" WHERE 1 = 0');
            }

            return $work($rowLocks);
        });
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeThread(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'title' => (string) $row['title'],
            'creatorId' => (string) $row['creatorId'],
            'resourceType' => isset($row['resourceType']) ? (string) $row['resourceType'] : null,
            'resourceId' => isset($row['resourceId']) ? (string) $row['resourceId'] : null,
            'closed' => (bool) $row['closed'],
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeMessage(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'threadId' => (string) $row['threadId'],
            'userId' => (string) $row['userId'],
            'body' => (string) $row['body'],
            'editedAt' => isset($row['editedAt']) ? (string) $row['editedAt'] : null,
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
