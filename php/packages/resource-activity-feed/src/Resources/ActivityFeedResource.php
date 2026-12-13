<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Database\Connection;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use Molecule\Core\I18n;
use PDO;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * Activity feed service and HTTP handlers (`@molecule/api-resource-activity-feed`).
 */
final readonly class ActivityFeedResource
{
    public const string ACTIVITIES_TABLE = 'activities';

    public const string SEEN_STATUS_TABLE = 'activity_seen_status';

    public const int MAX_LIST_LIMIT = 500;

    private Database $database;

    private I18n $i18n;

    public function __construct(private Bonds $bonds, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    public static function schemaSql(): string
    {
        return <<<'SQL'
CREATE TABLE IF NOT EXISTS "activities" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "actorId" VARCHAR(255) NOT NULL,
  "action" VARCHAR(255) NOT NULL,
  "resourceType" VARCHAR(255) NOT NULL,
  "resourceId" VARCHAR(255) NOT NULL,
  "metadata" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "idx_activities_createdAt" ON "activities" ("createdAt" DESC);
CREATE INDEX IF NOT EXISTS "idx_activities_resource" ON "activities" ("resourceType", "resourceId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "idx_activities_actor" ON "activities" ("actorId");

CREATE TABLE IF NOT EXISTS "activity_seen_status" (
  "userId" VARCHAR(255) PRIMARY KEY NOT NULL,
  "lastSeenActivityId" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /** @return list<array{method:string,path:string,handler:string,middlewares?:list<string>}> */
    public static function routes(): array
    {
        return [
            ['method' => 'post', 'path' => '/activities', 'handler' => 'logActivity', 'middlewares' => ['authenticate']],
            ['method' => 'get', 'path' => '/activities/feed', 'handler' => 'feed', 'middlewares' => ['authenticate']],
            ['method' => 'get', 'path' => '/activities/unseen', 'handler' => 'unseen', 'middlewares' => ['authenticate']],
            ['method' => 'post', 'path' => '/activities/seen', 'handler' => 'markSeen', 'middlewares' => ['authenticate']],
            ['method' => 'get', 'path' => '/activities/:resourceType/:resourceId', 'handler' => 'timeline'],
        ];
    }

    /**
     * @param  array{action:string,resourceType:string,resourceId:string,metadata?:?array<string,mixed>}  $data
     * @return array<string,mixed>
     */
    public function logActivity(string $actorId, array $data): array
    {
        $result = $this->store()->create(self::ACTIVITIES_TABLE, [
            'actorId' => $actorId,
            'action' => $data['action'],
            'resourceType' => $data['resourceType'],
            'resourceId' => $data['resourceId'],
            'metadata' => array_key_exists('metadata', $data) ? $data['metadata'] : null,
            'createdAt' => self::isoNow(),
        ]);

        return self::normalizeRow($result['data'] ?? []);
    }

    /**
     * @param  array{limit?:int,offset?:int,resourceType?:?string,action?:?string}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function getFeed(string $userId, array $options = []): array
    {
        $limit = $options['limit'] ?? 20;
        $offset = $options['offset'] ?? 0;

        $where = [];
        if (isset($options['resourceType'])) {
            $where[] = ['field' => 'resourceType', 'operator' => '=', 'value' => $options['resourceType']];
        }
        if (isset($options['action'])) {
            $where[] = ['field' => 'action', 'operator' => '=', 'value' => $options['action']];
        }

        $store = $this->store();
        $rows = $store->findMany(self::ACTIVITIES_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::ACTIVITIES_TABLE, $where);

        return [
            'data' => array_map(self::normalizeRow(...), $rows),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    /**
     * @param  array{limit?:int,offset?:int}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function getTimeline(string $resourceType, string $resourceId, array $options = []): array
    {
        $limit = $options['limit'] ?? 20;
        $offset = $options['offset'] ?? 0;

        $where = [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
        ];

        $store = $this->store();
        $rows = $store->findMany(self::ACTIVITIES_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::ACTIVITIES_TABLE, $where);

        return [
            'data' => array_map(self::normalizeRow(...), $rows),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    public function markSeen(string $userId, string $upToId): void
    {
        $store = $this->store();
        $where = [['field' => 'userId', 'operator' => '=', 'value' => $userId]];
        $existing = $store->findMany(self::SEEN_STATUS_TABLE, ['where' => $where, 'limit' => 1]);
        $now = self::isoNow();
        if ($existing !== []) {
            $store->updateMany(self::SEEN_STATUS_TABLE, $where, [
                'lastSeenActivityId' => $upToId,
                'updatedAt' => $now,
            ]);
        } else {
            $store->create(self::SEEN_STATUS_TABLE, [
                'userId' => $userId,
                'lastSeenActivityId' => $upToId,
                'updatedAt' => $now,
            ]);
        }
    }

    public function getUnseenCount(string $userId): int
    {
        $store = $this->store();
        $seenStatuses = $store->findMany(self::SEEN_STATUS_TABLE, [
            'where' => [['field' => 'userId', 'operator' => '=', 'value' => $userId]],
            'limit' => 1,
        ]);
        if ($seenStatuses === []) {
            return $store->count(self::ACTIVITIES_TABLE, []);
        }

        $lastSeen = $store->findById(self::ACTIVITIES_TABLE, (string) $seenStatuses[0]['lastSeenActivityId']);
        if ($lastSeen === null) {
            return $store->count(self::ACTIVITIES_TABLE, []);
        }

        return $store->count(self::ACTIVITIES_TABLE, [
            ['field' => 'createdAt', 'operator' => '>', 'value' => $lastSeen['createdAt']],
        ]);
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

        if ($upper === 'POST' && $trimmed === '/activities') {
            return $this->handleLog($body, $userId);
        }
        if ($upper === 'GET' && $trimmed === '/activities/feed') {
            return $this->handleFeed($query, $userId);
        }
        if ($upper === 'GET' && $trimmed === '/activities/unseen') {
            return $this->handleUnseen($userId);
        }
        if ($upper === 'POST' && $trimmed === '/activities/seen') {
            return $this->handleMarkSeen($body, $userId);
        }
        if ($upper === 'GET' && preg_match('#^/activities/([^/]*)/([^/]*)$#', $trimmed, $m) === 1) {
            return $this->handleTimeline(rawurldecode($m[1]), rawurldecode($m[2]), $query, $userId);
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
     * @param  array<string,mixed>  $body
     * @return array{status:int,body:mixed}
     */
    public function handleLog(array $body, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }

        $issues = [];
        foreach (['action', 'resourceType', 'resourceId'] as $field) {
            $value = $body[$field] ?? null;
            if (! is_string($value)) {
                $issues[] = $field.': Invalid input: expected string, received '.self::jsType($value, array_key_exists($field, $body));
            } elseif ($value === '') {
                $issues[] = $field.': Too small: expected string to have >=1 characters';
            } elseif (self::utf16Len($value) > 255) {
                $issues[] = $field.': Too big: expected string to have <=255 characters';
            }
        }
        if (array_key_exists('metadata', $body)) {
            if ($body['metadata'] === null) {
                $issues[] = 'metadata: Invalid input: expected record, received null';
            } elseif (! is_array($body['metadata']) || ($body['metadata'] !== [] && array_is_list($body['metadata']))) {
                $issues[] = 'metadata: Invalid input: expected record, received '.self::jsType($body['metadata'], true);
            }
        }

        if ($issues !== []) {
            return [
                'status' => 400,
                'body' => ['error' => implode(', ', $issues), 'errorKey' => 'activityFeed.error.validationFailed'],
            ];
        }

        try {
            $input = [
                'action' => (string) $body['action'],
                'resourceType' => (string) $body['resourceType'],
                'resourceId' => (string) $body['resourceId'],
            ];
            if (array_key_exists('metadata', $body) && is_array($body['metadata'])) {
                $input['metadata'] = $body['metadata'];
            }

            return ['status' => 201, 'body' => $this->logActivity($userId, $input)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to log activity', ['userId' => $userId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('activityFeed.error.logFailed', null, ['defaultValue' => 'Failed to log activity']),
                    'errorKey' => 'activityFeed.error.logFailed',
                ],
            ];
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function handleFeed(array $query, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }

        $parsedLimit = self::jsParseInt($query['limit'] ?? null);
        $limit = min(self::MAX_LIST_LIMIT, max(1, ($parsedLimit !== null && $parsedLimit !== 0) ? $parsedLimit : 20));
        $parsedOffset = self::jsParseInt($query['offset'] ?? null);
        $offset = $parsedOffset ?? 0;
        $resourceType = isset($query['resourceType']) && is_string($query['resourceType']) ? $query['resourceType'] : null;
        $action = isset($query['action']) && is_string($query['action']) ? $query['action'] : null;

        try {
            return [
                'status' => 200,
                'body' => $this->getFeed($userId, [
                    'limit' => $limit,
                    'offset' => $offset,
                    'resourceType' => $resourceType,
                    'action' => $action,
                ]),
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get activity feed', ['userId' => $userId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('activityFeed.error.feedFailed', null, ['defaultValue' => 'Failed to get activity feed']),
                    'errorKey' => 'activityFeed.error.feedFailed',
                ],
            ];
        }
    }

    /** @return array{status:int,body:mixed} */
    public function handleUnseen(?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }

        try {
            return ['status' => 200, 'body' => ['count' => $this->getUnseenCount($userId)]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get unseen count', ['userId' => $userId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('activityFeed.error.unseenFailed', null, ['defaultValue' => 'Failed to get unseen count']),
                    'errorKey' => 'activityFeed.error.unseenFailed',
                ],
            ];
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{status:int,body:mixed}
     */
    public function handleMarkSeen(array $body, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }

        $upToId = $body['upToId'] ?? null;
        if (! is_string($upToId)) {
            return [
                'status' => 400,
                'body' => [
                    'error' => 'upToId: Invalid input: expected string, received '.self::jsType($upToId, array_key_exists('upToId', $body)),
                    'errorKey' => 'activityFeed.error.validationFailed',
                ],
            ];
        }
        if ($upToId === '') {
            return [
                'status' => 400,
                'body' => [
                    'error' => 'upToId: Too small: expected string to have >=1 characters',
                    'errorKey' => 'activityFeed.error.validationFailed',
                ],
            ];
        }
        if (self::utf16Len($upToId) > 255) {
            return [
                'status' => 400,
                'body' => [
                    'error' => 'upToId: Too big: expected string to have <=255 characters',
                    'errorKey' => 'activityFeed.error.validationFailed',
                ],
            ];
        }

        try {
            $this->markSeen($userId, $upToId);

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to mark activities as seen', ['userId' => $userId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('activityFeed.error.markSeenFailed', null, ['defaultValue' => 'Failed to mark activities as seen']),
                    'errorKey' => 'activityFeed.error.markSeenFailed',
                ],
            ];
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function handleTimeline(string $resourceType, string $resourceId, array $query, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return [
                'status' => 401,
                'body' => [
                    'error' => $this->i18n->t('auth.unauthorized', null, ['defaultValue' => 'Unauthorized']),
                    'errorKey' => 'auth.unauthorized',
                ],
            ];
        }
        if ($resourceType === '' || $resourceId === '') {
            return [
                'status' => 400,
                'body' => [
                    'error' => $this->i18n->t('activityFeed.error.missingResource', null, ['defaultValue' => 'Resource type and ID are required']),
                    'errorKey' => 'activityFeed.error.missingResource',
                ],
            ];
        }

        $parsedLimit = self::jsParseInt($query['limit'] ?? null);
        $limit = min(self::MAX_LIST_LIMIT, max(1, ($parsedLimit !== null && $parsedLimit !== 0) ? $parsedLimit : 20));
        $parsedOffset = self::jsParseInt($query['offset'] ?? null);
        $offset = $parsedOffset ?? 0;

        try {
            return [
                'status' => 200,
                'body' => $this->getTimeline($resourceType, $resourceId, ['limit' => $limit, 'offset' => $offset]),
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get timeline', ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('activityFeed.error.timelineFailed', null, ['defaultValue' => 'Failed to get timeline']),
                    'errorKey' => 'activityFeed.error.timelineFailed',
                ],
            ];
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

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeRow(array $row): array
    {
        $metadata = $row['metadata'] ?? null;
        if (is_string($metadata)) {
            $decoded = json_decode($metadata, true);
            $metadata = is_array($decoded) ? $decoded : null;
        } elseif (! is_array($metadata)) {
            $metadata = null;
        }

        return [
            'id' => (string) ($row['id'] ?? ''),
            'actorId' => (string) ($row['actorId'] ?? ''),
            'action' => (string) ($row['action'] ?? ''),
            'resourceType' => (string) ($row['resourceType'] ?? ''),
            'resourceId' => (string) ($row['resourceId'] ?? ''),
            'metadata' => $metadata,
            'createdAt' => (string) ($row['createdAt'] ?? ''),
        ];
    }

    private static function jsParseInt(mixed $value): ?int
    {
        if ($value === null || is_array($value) || is_object($value)) {
            return null;
        }
        $str = is_bool($value) ? ($value ? 'true' : 'false') : (string) $value;
        if (preg_match('/^\s*([+-]?\d+)/', $str, $m) === 1) {
            return (int) $m[1];
        }

        return null;
    }

    private static function jsType(mixed $value, bool $present): string
    {
        if (! $present) {
            return 'undefined';
        }

        return match (true) {
            $value === null => 'null',
            is_bool($value) => 'boolean',
            is_int($value) || is_float($value) => 'number',
            is_string($value) => 'string',
            is_array($value) && array_is_list($value) => 'array',
            default => 'object',
        };
    }

    private static function utf16Len(string $value): int
    {
        return intdiv(strlen(mb_convert_encoding($value, 'UTF-16LE', 'UTF-8')), 2);
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
