<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Ramsey\Uuid\Uuid;
use RuntimeException;
use Throwable;

/**
 * 1:1 messaging resource with canonical participant threads, unread counters,
 * optional attachments, soft deletes, and best-effort realtime broadcasts
 * (`@molecule/api-resource-message`).
 */
final class MessageResource
{
    public const string THREADS_TABLE = 'message_threads';

    public const string MESSAGES_TABLE = 'messages';

    public const string EVENT_MESSAGE_SENT = 'message:sent';

    public const string EVENT_MESSAGE_READ = 'message:read';

    private const int DEFAULT_PAGE_SIZE = 50;

    private const int MAX_PAGE_SIZE = 200;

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
        $json = $driver === 'pgsql' ? "JSONB NOT NULL DEFAULT '[]'::jsonb" : "TEXT NOT NULL DEFAULT '[]'";

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "message_threads" (
              "id" {$uuid},
              "participantAId" TEXT NOT NULL,
              "participantBId" TEXT NOT NULL,
              "lastMessageAt" {$ts},
              "unreadCountA" INTEGER NOT NULL DEFAULT 0 CHECK ("unreadCountA" >= 0),
              "unreadCountB" INTEGER NOT NULL DEFAULT 0 CHECK ("unreadCountB" >= 0),
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now},
              CONSTRAINT "message_threads_distinct_participants" CHECK ("participantAId" <> "participantBId"),
              CONSTRAINT "message_threads_canonical_order" CHECK ("participantAId" < "participantBId"),
              CONSTRAINT "message_threads_pair_unique" UNIQUE ("participantAId", "participantBId")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_message_threads_b" ON "message_threads" ("participantBId")',
            'CREATE INDEX IF NOT EXISTS "idx_message_threads_last_message" ON "message_threads" ("lastMessageAt" DESC)',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "messages" (
              "id" {$uuid},
              "threadId" TEXT NOT NULL REFERENCES "message_threads"("id") ON DELETE CASCADE,
              "senderId" TEXT NOT NULL,
              "body" TEXT NOT NULL,
              "attachments" {$json},
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "editedAt" {$ts},
              "deletedAt" {$ts}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_messages_thread_created" ON "messages" ("threadId", "createdAt" DESC)',
            'CREATE INDEX IF NOT EXISTS "idx_messages_sender" ON "messages" ("senderId")',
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

    public static function threadRoomId(string $threadId): string
    {
        return "thread:{$threadId}";
    }

    /** @return array{0:string,1:string} */
    public static function canonicaliseParticipants(string $a, string $b): array
    {
        if ($a === $b) {
            throw new InvalidArgumentException('Cannot create a 1:1 thread with the same participant on both sides');
        }

        return strcmp($a, $b) < 0 ? [$a, $b] : [$b, $a];
    }

    public function storedId(string $id): ?string
    {
        if (! $this->database->hasPool()) {
            return $id;
        }
        $stripped = preg_replace('/^urn:uuid:|^uuid:/', '', $id) ?? $id;
        $stripped = trim($stripped, '{}');
        $digits = str_replace('-', '', $stripped);
        if (preg_match('/^[a-f\d]{32}$/i', $digits) !== 1) {
            return null;
        }
        $lower = strtolower($digits);

        return substr($lower, 0, 8).'-'.substr($lower, 8, 4).'-'.substr($lower, 12, 4).'-'.substr($lower, 16, 4).'-'.substr($lower, 20, 12);
    }

    /** @return array<string,mixed> */
    public function getOrCreateThread(string $a, string $b): array
    {
        [$participantAId, $participantBId] = self::canonicaliseParticipants($a, $b);

        if ($this->database->hasPool()) {
            $result = $this->database->query(
                'INSERT INTO "message_threads" ("id", "participantAId", "participantBId") VALUES (?, ?, ?) '.
                'ON CONFLICT ("participantAId", "participantBId") DO UPDATE '.
                'SET "participantAId" = EXCLUDED."participantAId" RETURNING *',
                [Uuid::uuid4()->toString(), $participantAId, $participantBId],
            );
            if (! isset($result['rows'][0])) {
                throw new RuntimeException('Failed to create message thread');
            }

            return self::normalizeThread($result['rows'][0]);
        }

        $store = $this->database->getStore();
        $existing = $store->findOne(self::THREADS_TABLE, [
            ['field' => 'participantAId', 'operator' => '=', 'value' => $participantAId],
            ['field' => 'participantBId', 'operator' => '=', 'value' => $participantBId],
        ]);
        if ($existing !== null) {
            return self::normalizeThread($existing);
        }

        $created = $store->create(self::THREADS_TABLE, [
            'participantAId' => $participantAId,
            'participantBId' => $participantBId,
            'lastMessageAt' => null,
            'unreadCountA' => 0,
            'unreadCountB' => 0,
        ]);
        if (! is_array($created['data'] ?? null)) {
            throw new RuntimeException('Failed to create message thread');
        }

        return self::normalizeThread($created['data']);
    }

    /** @return array<string,mixed>|null */
    public function getThreadById(string $threadId): ?array
    {
        $id = $this->storedId($threadId);
        if ($id === null) {
            return null;
        }
        $row = $this->database->getStore()->findById(self::THREADS_TABLE, $id);

        return $row !== null ? self::normalizeThread($row) : null;
    }

    /**
     * @param  array{limit?:int,offset?:int}  $options
     * @return list<array<string,mixed>>
     */
    public function listThreadsForParticipant(string $participantId, array $options = []): array
    {
        $limit = self::clampLimit($options['limit'] ?? null, self::DEFAULT_PAGE_SIZE);
        $offset = max(0, $options['offset'] ?? 0);

        if ($this->database->hasPool()) {
            $result = $this->database->query(
                'SELECT * FROM "message_threads" WHERE "participantAId" = ? OR "participantBId" = ? '.
                'ORDER BY "lastMessageAt" DESC NULLS LAST, "id" DESC LIMIT ? OFFSET ?',
                [$participantId, $participantId, $limit, $offset],
            );

            return array_map(self::normalizeThread(...), $result['rows']);
        }

        $store = $this->database->getStore();
        $asA = $store->findMany(self::THREADS_TABLE, [
            'where' => [['field' => 'participantAId', 'operator' => '=', 'value' => $participantId]],
            'orderBy' => [['field' => 'lastMessageAt', 'direction' => 'desc']],
            'limit' => $limit + $offset,
        ]);
        $asB = $store->findMany(self::THREADS_TABLE, [
            'where' => [['field' => 'participantBId', 'operator' => '=', 'value' => $participantId]],
            'orderBy' => [['field' => 'lastMessageAt', 'direction' => 'desc']],
            'limit' => $limit + $offset,
        ]);
        $merged = array_merge($asA, $asB);
        usort($merged, static function (array $x, array $y): int {
            $xt = (string) ($x['lastMessageAt'] ?? '');
            $yt = (string) ($y['lastMessageAt'] ?? '');
            if ($xt === $yt) {
                return strcmp((string) $y['id'], (string) $x['id']);
            }

            return strcmp($yt, $xt);
        });

        return array_map(self::normalizeThread(...), array_slice($merged, $offset, $limit));
    }

    /**
     * @param  list<array{url:string,mime:string}>  $attachments
     * @return array<string,mixed>
     */
    public function sendMessage(string $threadId, string $senderId, string $body, array $attachments = []): array
    {
        if (trim($body) === '') {
            throw new InvalidArgumentException('Message body must be non-empty');
        }
        $id = $this->storedId($threadId);
        if ($id === null) {
            throw new RuntimeException("Thread not found: {$threadId}");
        }

        $message = $this->storeWrite(self::THREADS_TABLE, $id, function () use ($id, $threadId, $senderId, $body, $attachments): array {
            $store = $this->database->getStore();
            $thread = $store->findById(self::THREADS_TABLE, $id);
            if ($thread === null) {
                throw new RuntimeException("Thread not found: {$threadId}");
            }
            if ($senderId !== $thread['participantAId'] && $senderId !== $thread['participantBId']) {
                throw new RuntimeException('Sender is not a participant in this thread');
            }

            $now = self::isoNow();
            $result = $store->create(self::MESSAGES_TABLE, [
                'threadId' => $id,
                'senderId' => $senderId,
                'body' => $body,
                'attachments' => json_encode($attachments, JSON_THROW_ON_ERROR),
                'createdAt' => $now,
                'editedAt' => null,
                'deletedAt' => null,
            ]);
            if (! is_array($result['data'] ?? null)) {
                throw new RuntimeException('Failed to persist message');
            }

            $recipientField = $senderId === $thread['participantAId'] ? 'unreadCountB' : 'unreadCountA';
            $store->updateById(self::THREADS_TABLE, $id, [
                'lastMessageAt' => $now,
                $recipientField => ((int) $thread[$recipientField]) + 1,
                'updatedAt' => $now,
            ]);

            return self::normalizeMessage($result['data']);
        });

        $this->broadcastSafely(self::threadRoomId($id), self::EVENT_MESSAGE_SENT, $message);

        return $message;
    }

    public function markRead(string $threadId, string $readerId): void
    {
        $id = $this->storedId($threadId);
        if ($id === null) {
            throw new RuntimeException("Thread not found: {$threadId}");
        }

        $readAt = $this->storeWrite(self::THREADS_TABLE, $id, function () use ($id, $threadId, $readerId): string {
            $store = $this->database->getStore();
            $thread = $store->findById(self::THREADS_TABLE, $id);
            if ($thread === null) {
                throw new RuntimeException("Thread not found: {$threadId}");
            }
            if ($readerId !== $thread['participantAId'] && $readerId !== $thread['participantBId']) {
                throw new RuntimeException('Reader is not a participant in this thread');
            }

            $now = self::isoNow();
            $counterField = $readerId === $thread['participantAId'] ? 'unreadCountA' : 'unreadCountB';
            $store->updateById(self::THREADS_TABLE, $id, [
                $counterField => 0,
                'updatedAt' => $now,
            ]);

            return $now;
        });

        $this->broadcastSafely(self::threadRoomId($id), self::EVENT_MESSAGE_READ, [
            'threadId' => $id,
            'readerId' => $readerId,
            'readAt' => $readAt,
        ]);
    }

    /**
     * @param  array{before?:?string,limit?:int}  $options
     * @return list<array<string,mixed>>
     */
    public function listMessages(string $threadId, array $options = []): array
    {
        $limit = self::clampLimit($options['limit'] ?? null, self::DEFAULT_PAGE_SIZE);
        $id = $this->storedId($threadId);
        if ($id === null) {
            return [];
        }

        $where = [['field' => 'threadId', 'operator' => '=', 'value' => $id]];
        if (isset($options['before']) && $options['before'] !== '') {
            $where[] = ['field' => 'createdAt', 'operator' => '<', 'value' => $options['before']];
        }

        $rows = $this->database->getStore()->findMany(self::MESSAGES_TABLE, [
            'where' => $where,
            'orderBy' => [
                ['field' => 'createdAt', 'direction' => 'desc'],
                ['field' => 'id', 'direction' => 'desc'],
            ],
            'limit' => $limit,
        ]);

        return array_map(self::normalizeMessage(...), $rows);
    }

    /** @return array<string,mixed>|null */
    public function editMessage(string $messageId, string $senderId, string $body): ?array
    {
        if (trim($body) === '') {
            throw new InvalidArgumentException('Message body must be non-empty');
        }
        $id = $this->storedId($messageId);
        if ($id === null) {
            return null;
        }

        return $this->storeWrite(self::MESSAGES_TABLE, $id, function () use ($id, $senderId, $body): ?array {
            $store = $this->database->getStore();
            $existing = $store->findById(self::MESSAGES_TABLE, $id);
            if ($existing === null || $existing['senderId'] !== $senderId || ! empty($existing['deletedAt'])) {
                return null;
            }
            $result = $store->updateById(self::MESSAGES_TABLE, $id, [
                'body' => $body,
                'editedAt' => self::isoNow(),
            ]);

            return is_array($result['data'] ?? null) ? self::normalizeMessage($result['data']) : null;
        });
    }

    public function deleteMessage(string $messageId, string $senderId): bool
    {
        $id = $this->storedId($messageId);
        if ($id === null) {
            return false;
        }

        return $this->storeWrite(self::MESSAGES_TABLE, $id, function () use ($id, $senderId): bool {
            $store = $this->database->getStore();
            $existing = $store->findById(self::MESSAGES_TABLE, $id);
            if ($existing === null || $existing['senderId'] !== $senderId || ! empty($existing['deletedAt'])) {
                return false;
            }
            $store->updateById(self::MESSAGES_TABLE, $id, [
                'deletedAt' => self::isoNow(),
                'body' => '',
                'attachments' => '[]',
            ]);

            return true;
        });
    }

    public function getTotalUnreadCount(string $participantId): int
    {
        if ($this->database->hasPool()) {
            $result = $this->database->query(
                'SELECT COALESCE(SUM(CASE WHEN "participantAId" = ? THEN "unreadCountA" ELSE "unreadCountB" END), 0) AS total '.
                'FROM "message_threads" WHERE "participantAId" = ? OR "participantBId" = ?',
                [$participantId, $participantId, $participantId],
            );

            return (int) ($result['rows'][0]['total'] ?? 0);
        }

        $store = $this->database->getStore();
        $asA = $store->findMany(self::THREADS_TABLE, [
            'where' => [['field' => 'participantAId', 'operator' => '=', 'value' => $participantId]],
            'limit' => 1000,
        ]);
        $asB = $store->findMany(self::THREADS_TABLE, [
            'where' => [['field' => 'participantBId', 'operator' => '=', 'value' => $participantId]],
            'limit' => 1000,
        ]);
        $total = 0;
        foreach ($asA as $t) {
            $total += (int) ($t['unreadCountA'] ?? 0);
        }
        foreach ($asB as $t) {
            $total += (int) ($t['unreadCountB'] ?? 0);
        }

        return $total;
    }

    public function countMessages(string $threadId): int
    {
        $id = $this->storedId($threadId);
        if ($id === null) {
            return 0;
        }

        return $this->database->getStore()->count(self::MESSAGES_TABLE, [
            ['field' => 'threadId', 'operator' => '=', 'value' => $id],
        ]);
    }

    /**
     * Dispatch an HTTP request against the message routes.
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

        if ($cleanPath === '/message-threads' && $upper === 'POST') {
            return $this->handleCreateThread($body, $session);
        }
        if ($cleanPath === '/message-threads' && $upper === 'GET') {
            return $this->handleListThreads($query, $session);
        }
        if ($cleanPath === '/message-threads/unread-count' && $upper === 'GET') {
            return $this->handleUnreadCount($session);
        }
        if (preg_match('#^/message-threads/messages/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'PATCH' => $this->handleEditMessage($m[1], $body, $session),
                'DELETE' => $this->handleDeleteMessage($m[1], $session),
                default => $this->error(404, 'message.error.messageNotFound', 'Message not found or not editable'),
            };
        }
        if (preg_match('#^/message-threads/([^/]+)/messages$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->handleListMessages($m[1], $query, $session),
                'POST' => $this->handleSendMessage($m[1], $body, $session),
                default => $this->error(404, 'message.error.threadNotFound', 'Thread not found'),
            };
        }
        if (preg_match('#^/message-threads/([^/]+)/read$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handleMarkRead($m[1], $session);
        }
        if (preg_match('#^/message-threads/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleReadThread($m[1], $session);
        }

        return $this->error(404, 'message.error.threadNotFound', 'Thread not found');
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreateThread(array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $rawParticipant = $body['participantId'] ?? null;
        if (! is_string($rawParticipant) || $rawParticipant === '' || mb_strlen($rawParticipant) > 255) {
            return [
                'status' => 400,
                'body' => ['error' => 'participantId: Expected non-empty string', 'errorKey' => 'message.error.validationFailed'],
            ];
        }

        $participantId = $this->storedId($rawParticipant);
        if ($participantId === null) {
            return [
                'status' => 400,
                'body' => ['error' => 'Participant ID is invalid', 'errorKey' => 'message.error.validationFailed'],
            ];
        }

        if ($participantId === $userId) {
            return $this->error(400, 'message.error.selfThread', 'Cannot start a thread with yourself');
        }

        try {
            return ['status' => 201, 'body' => $this->getOrCreateThread($userId, $participantId)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create message thread', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'message.error.threadCreateFailed', 'Failed to create thread');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleListThreads(array $query, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $rawLimit = isset($query['limit']) && is_scalar($query['limit']) ? (int) $query['limit'] : 0;
        $limit = min(self::MAX_LIST_LIMIT, max(1, $rawLimit !== 0 ? $rawLimit : 50));
        $offset = isset($query['offset']) && is_scalar($query['offset']) ? min(2_147_483_647, max(0, (int) $query['offset'])) : 0;

        try {
            return [
                'status' => 200,
                'body' => [
                    'data' => $this->listThreadsForParticipant($userId, ['limit' => $limit, 'offset' => $offset]),
                    'limit' => $limit,
                    'offset' => $offset,
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list threads', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'message.error.listThreadsFailed', 'Failed to list threads');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleReadThread(string $threadId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $thread = $this->getThreadById($threadId);
            if ($thread === null) {
                return $this->error(404, 'message.error.threadNotFound', 'Thread not found');
            }
            if ($thread['participantAId'] !== $userId && $thread['participantBId'] !== $userId) {
                return $this->error(403, 'message.error.notParticipant', 'You are not a participant in this thread');
            }

            return ['status' => 200, 'body' => $thread];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read thread', ['threadId' => $threadId, 'error' => $error]);

            return $this->error(500, 'message.error.readThreadFailed', 'Failed to read thread');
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

        $thread = $this->getThreadById($threadId);
        if ($thread === null) {
            return $this->error(404, 'message.error.threadNotFound', 'Thread not found');
        }
        if ($thread['participantAId'] !== $userId && $thread['participantBId'] !== $userId) {
            return $this->error(403, 'message.error.notParticipant', 'You are not a participant in this thread');
        }

        $beforeIso = null;
        if (isset($query['before']) && is_string($query['before']) && $query['before'] !== '') {
            try {
                $dt = new DateTimeImmutable($query['before']);
                $beforeIso = $dt->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
            } catch (Throwable) {
                return [
                    'status' => 400,
                    'body' => ['error' => 'Invalid message timestamp', 'errorKey' => 'message.error.validationFailed'],
                ];
            }
        }
        $rawLimit = isset($query['limit']) && is_scalar($query['limit']) ? (int) $query['limit'] : 0;
        $limit = min(self::MAX_LIST_LIMIT, max(1, $rawLimit !== 0 ? $rawLimit : 50));

        try {
            return [
                'status' => 200,
                'body' => [
                    'data' => $this->listMessages($threadId, ['before' => $beforeIso, 'limit' => $limit]),
                    'limit' => $limit,
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list messages', ['threadId' => $threadId, 'error' => $error]);

            return $this->error(500, 'message.error.listMessagesFailed', 'Failed to list messages');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleSendMessage(string $threadId, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $msgBody = $body['body'] ?? null;
        if (! is_string($msgBody) || mb_strlen($msgBody) < 1 || mb_strlen($msgBody) > 10_000 || trim($msgBody) === '') {
            return [
                'status' => 400,
                'body' => ['error' => 'body: Message body must be non-empty', 'errorKey' => 'message.error.validationFailed'],
            ];
        }

        /** @var list<array{url:string,mime:string}> $attachments */
        $attachments = [];
        if (array_key_exists('attachments', $body)) {
            if (! is_array($body['attachments']) || ! array_is_list($body['attachments']) || count($body['attachments']) > 20) {
                return [
                    'status' => 400,
                    'body' => ['error' => 'attachments: Invalid attachments list', 'errorKey' => 'message.error.validationFailed'],
                ];
            }
            foreach ($body['attachments'] as $att) {
                if (
                    ! is_array($att)
                    || ! is_string($att['url'] ?? null) || mb_strlen($att['url']) > 2048 || filter_var($att['url'], FILTER_VALIDATE_URL) === false
                    || ! is_string($att['mime'] ?? null) || $att['mime'] === '' || mb_strlen($att['mime']) > 255
                ) {
                    return [
                        'status' => 400,
                        'body' => ['error' => 'attachments: Invalid attachment entry', 'errorKey' => 'message.error.validationFailed'],
                    ];
                }
                $attachments[] = ['url' => $att['url'], 'mime' => $att['mime']];
            }
        }

        try {
            return ['status' => 201, 'body' => $this->sendMessage($threadId, $userId, $msgBody, $attachments)];
        } catch (Throwable $error) {
            $msg = $error->getMessage();
            if (str_contains($msg, 'not found')) {
                return $this->error(404, 'message.error.threadNotFound', 'Thread not found');
            }
            if (str_contains($msg, 'not a participant')) {
                return $this->error(403, 'message.error.notParticipant', 'You are not a participant in this thread');
            }
            $this->bonds->getLogger()->error('Failed to send message', ['threadId' => $threadId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'message.error.sendFailed', 'Failed to send message');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleMarkRead(string $threadId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $this->markRead($threadId, $userId);

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $msg = $error->getMessage();
            if (str_contains($msg, 'not found')) {
                return $this->error(404, 'message.error.threadNotFound', 'Thread not found');
            }
            if (str_contains($msg, 'not a participant')) {
                return $this->error(403, 'message.error.notParticipant', 'You are not a participant in this thread');
            }
            $this->bonds->getLogger()->error('Failed to mark thread as read', ['threadId' => $threadId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'message.error.markReadFailed', 'Failed to mark thread as read');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleEditMessage(string $messageId, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $msgBody = $body['body'] ?? null;
        if (! is_string($msgBody) || mb_strlen($msgBody) < 1 || mb_strlen($msgBody) > 10_000 || trim($msgBody) === '') {
            return [
                'status' => 400,
                'body' => ['error' => 'body: Message body must be non-empty', 'errorKey' => 'message.error.validationFailed'],
            ];
        }

        try {
            $updated = $this->editMessage($messageId, $userId, $msgBody);
            if ($updated === null) {
                return $this->error(404, 'message.error.messageNotFound', 'Message not found or not editable');
            }

            return ['status' => 200, 'body' => $updated];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to edit message', ['messageId' => $messageId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'message.error.editFailed', 'Failed to edit message');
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
                return $this->error(404, 'message.error.messageNotFound', 'Message not found or not editable');
            }

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete message', ['messageId' => $messageId, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'message.error.deleteFailed', 'Failed to delete message');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUnreadCount(?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            return ['status' => 200, 'body' => ['unreadCount' => $this->getTotalUnreadCount($userId)]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get unread count', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'message.error.unreadCountFailed', 'Failed to get unread count');
        }
    }

    /**
     * @template T
     *
     * @param  Closure():T  $work
     * @return T
     */
    private function storeWrite(string $table, string $id, Closure $work): mixed
    {
        if (! $this->database->hasPool()) {
            return $work();
        }
        $pool = $this->database->getPool();

        return $pool->transaction(function () use ($pool, $table, $id, $work): mixed {
            if ($pool->getDriverName() === 'pgsql') {
                $this->database->query("SELECT \"id\" FROM \"{$table}\" WHERE \"id\" = ? FOR UPDATE", [$id]);
            } else {
                $this->database->query("UPDATE \"{$table}\" SET \"id\" = \"id\" WHERE 1 = 0");
            }

            return $work();
        });
    }

    private function broadcastSafely(string $roomId, string $event, mixed $payload): void
    {
        $realtime = $this->bonds->get('realtime');
        if (is_object($realtime) && is_callable([$realtime, 'broadcast'])) {
            try {
                $fn = [$realtime, 'broadcast'];
                $fn($roomId, $event, $payload);
            } catch (Throwable) {
                // Best-effort realtime delivery
            }
        }
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeThread(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'participantAId' => (string) $row['participantAId'],
            'participantBId' => (string) $row['participantBId'],
            'lastMessageAt' => isset($row['lastMessageAt']) ? (string) $row['lastMessageAt'] : null,
            'unreadCountA' => (int) ($row['unreadCountA'] ?? 0),
            'unreadCountB' => (int) ($row['unreadCountB'] ?? 0),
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
        $rawAttachments = $row['attachments'] ?? [];
        if (is_string($rawAttachments)) {
            try {
                $decoded = json_decode($rawAttachments, true, flags: JSON_THROW_ON_ERROR);
                $rawAttachments = is_array($decoded) ? $decoded : [];
            } catch (Throwable) {
                $rawAttachments = [];
            }
        }

        return [
            'id' => (string) $row['id'],
            'threadId' => (string) $row['threadId'],
            'senderId' => (string) $row['senderId'],
            'body' => (string) $row['body'],
            'attachments' => is_array($rawAttachments) && array_is_list($rawAttachments) ? $rawAttachments : [],
            'createdAt' => (string) $row['createdAt'],
            'editedAt' => isset($row['editedAt']) ? (string) $row['editedAt'] : null,
            'deletedAt' => isset($row['deletedAt']) ? (string) $row['deletedAt'] : null,
        ];
    }

    private static function clampLimit(?int $value, int $fallback): int
    {
        if ($value === null || $value <= 0) {
            return $fallback;
        }

        return min($value, self::MAX_PAGE_SIZE);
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
