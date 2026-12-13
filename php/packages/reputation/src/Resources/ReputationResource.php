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
 * Per-user reputation/karma engine, persistence service, and public HTTP handlers (`@molecule/api-reputation`).
 */
final readonly class ReputationResource
{
    /** @var list<int> */
    public const array DEFAULT_LEVEL_THRESHOLDS = [0, 100, 500, 1000, 5000];

    public const string SCORES_TABLE = 'reputation_scores';

    public const string EVENTS_TABLE = 'reputation_events';

    public const string BADGES_TABLE = 'badges';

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
CREATE TABLE IF NOT EXISTS "badges" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "userId" TEXT NOT NULL,
  "kind" VARCHAR(64) NOT NULL,
  "awardedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("userId", "kind")
);
CREATE INDEX IF NOT EXISTS "badges_kind_index" ON "badges" ("kind");
CREATE INDEX IF NOT EXISTS "badges_awardedAt_index" ON "badges" ("awardedAt");

CREATE TABLE IF NOT EXISTS "reputation_events" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "userId" TEXT NOT NULL,
  "kind" VARCHAR(64) NOT NULL,
  "delta" INTEGER NOT NULL,
  "sourceId" TEXT,
  "metadata" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "reputation_events_userId_index" ON "reputation_events" ("userId");
CREATE INDEX IF NOT EXISTS "reputation_events_kind_index" ON "reputation_events" ("kind");
CREATE INDEX IF NOT EXISTS "reputation_events_sourceId_index" ON "reputation_events" ("sourceId");
CREATE INDEX IF NOT EXISTS "reputation_events_createdAt_index" ON "reputation_events" ("createdAt");

CREATE TABLE IF NOT EXISTS "reputation_scores" (
  "userId" TEXT PRIMARY KEY NOT NULL,
  "score" INTEGER NOT NULL DEFAULT 0,
  "level" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "reputation_scores_score_index" ON "reputation_scores" ("score");
CREATE INDEX IF NOT EXISTS "reputation_scores_level_index" ON "reputation_scores" ("level");
CREATE INDEX IF NOT EXISTS "reputation_scores_updatedAt_index" ON "reputation_scores" ("updatedAt");
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /** @return list<array{method:string,path:string,handler:string,middlewares:list<string>}> */
    public static function routes(): array
    {
        return [
            ['method' => 'get', 'path' => '/users/:id/reputation', 'handler' => 'getReputation', 'middlewares' => []],
            ['method' => 'get', 'path' => '/users/:id/badges', 'handler' => 'getBadges', 'middlewares' => []],
        ];
    }

    /**
     * Pure level computation from score and ascending thresholds.
     *
     * @param  list<int|float>  $thresholds
     */
    public static function computeLevel(int|float $score, array $thresholds = self::DEFAULT_LEVEL_THRESHOLDS): int
    {
        if ($thresholds === []) {
            return 0;
        }
        $level = 0;
        foreach ($thresholds as $i => $threshold) {
            if ($score >= $threshold) {
                $level = $i;
            } else {
                break;
            }
        }

        return $level;
    }

    /**
     * @param  array{sourceId?:?string,metadata?:?array<string,mixed>}|null  $source
     * @return array{userId:string,score:int,level:int,updatedAt:string}
     */
    public function recordEvent(string $userId, string $kind, int $delta, ?array $source = null): array
    {
        $store = $this->store();
        $now = self::isoNow();

        $store->create(self::EVENTS_TABLE, [
            'userId' => $userId,
            'kind' => $kind,
            'delta' => $delta,
            'sourceId' => $source['sourceId'] ?? null,
            'metadata' => array_key_exists('metadata', $source ?? []) ? $source['metadata'] : null,
            'createdAt' => $now,
        ]);

        $existing = $this->findScoreRow($userId);
        if ($existing === null) {
            $nextScore = $delta;
            $nextLevel = self::computeLevel($nextScore);
            $result = $store->create(self::SCORES_TABLE, [
                'userId' => $userId,
                'score' => $nextScore,
                'level' => $nextLevel,
                'updatedAt' => $now,
            ]);

            return $result['data'] !== null
                ? self::rowToScore($result['data'])
                : ['userId' => $userId, 'score' => $nextScore, 'level' => $nextLevel, 'updatedAt' => $now];
        }

        $nextScore = (int) $existing['score'] + $delta;
        $nextLevel = self::computeLevel($nextScore);
        $store->updateMany(
            self::SCORES_TABLE,
            [['field' => 'userId', 'operator' => '=', 'value' => $userId]],
            [
                'score' => $nextScore,
                'level' => $nextLevel,
                'updatedAt' => $now,
            ],
        );
        $updated = $this->findScoreRow($userId);

        return $updated !== null
            ? self::rowToScore($updated)
            : ['userId' => $userId, 'score' => $nextScore, 'level' => $nextLevel, 'updatedAt' => $now];
    }

    /** @return array{userId:string,score:int,level:int,updatedAt:string} */
    public function getScore(string $userId): array
    {
        $row = $this->findScoreRow($userId);

        return $row !== null
            ? self::rowToScore($row)
            : ['userId' => $userId, 'score' => 0, 'level' => 0, 'updatedAt' => '1970-01-01T00:00:00.000Z'];
    }

    /** @return list<array{id:string,userId:string,kind:string,delta:int,sourceId:?string,metadata:?array<string,mixed>,createdAt:string}> */
    public function getEvents(string $userId, int $limit = 50): array
    {
        $rows = $this->store()->findMany(self::EVENTS_TABLE, [
            'where' => [['field' => 'userId', 'operator' => '=', 'value' => $userId]],
            'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
            'limit' => $limit,
        ]);

        return array_map(self::rowToEvent(...), $rows);
    }

    /** @return array{id:string,userId:string,kind:string,awardedAt:string} */
    public function awardBadge(string $userId, string $badgeKind): array
    {
        $store = $this->store();
        $existing = $store->findOne(self::BADGES_TABLE, [
            ['field' => 'userId', 'operator' => '=', 'value' => $userId],
            ['field' => 'kind', 'operator' => '=', 'value' => $badgeKind],
        ]);
        if ($existing !== null) {
            return self::rowToBadge($existing);
        }

        $now = self::isoNow();
        $result = $store->create(self::BADGES_TABLE, [
            'userId' => $userId,
            'kind' => $badgeKind,
            'awardedAt' => $now,
        ]);

        return $result['data'] !== null
            ? self::rowToBadge($result['data'])
            : ['id' => '', 'userId' => $userId, 'kind' => $badgeKind, 'awardedAt' => $now];
    }

    /** @return list<array{id:string,userId:string,kind:string,awardedAt:string}> */
    public function listBadges(string $userId): array
    {
        $rows = $this->store()->findMany(self::BADGES_TABLE, [
            'where' => [['field' => 'userId', 'operator' => '=', 'value' => $userId]],
            'orderBy' => [['field' => 'awardedAt', 'direction' => 'desc']],
        ]);

        return array_map(self::rowToBadge(...), $rows);
    }

    public function revokeBadge(string $userId, string $badgeKind): bool
    {
        $result = $this->store()->deleteMany(self::BADGES_TABLE, [
            ['field' => 'userId', 'operator' => '=', 'value' => $userId],
            ['field' => 'kind', 'operator' => '=', 'value' => $badgeKind],
        ]);

        return $result['affected'] > 0;
    }

    /** @return array{status:int,body:mixed} */
    public function getReputation(?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return [
                'status' => 400,
                'body' => [
                    'error' => $this->i18n->t('reputation.error.missingUserId', null, ['defaultValue' => 'userId is required']),
                    'errorKey' => 'reputation.error.missingUserId',
                ],
            ];
        }

        try {
            return ['status' => 200, 'body' => $this->getScore($userId)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read reputation score', ['userId' => $userId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('reputation.error.readFailed', null, ['defaultValue' => 'Failed to read reputation']),
                    'errorKey' => 'reputation.error.readFailed',
                ],
            ];
        }
    }

    /** @return array{status:int,body:mixed} */
    public function getBadges(?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return [
                'status' => 400,
                'body' => [
                    'error' => $this->i18n->t('reputation.error.missingUserId', null, ['defaultValue' => 'userId is required']),
                    'errorKey' => 'reputation.error.missingUserId',
                ],
            ];
        }

        try {
            return ['status' => 200, 'body' => $this->listBadges($userId)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list badges', ['userId' => $userId, 'error' => $error]);

            return [
                'status' => 500,
                'body' => [
                    'error' => $this->i18n->t('reputation.error.badgesFailed', null, ['defaultValue' => 'Failed to list badges']),
                    'errorKey' => 'reputation.error.badgesFailed',
                ],
            ];
        }
    }

    /** @return array{status:int,body:mixed} */
    public function dispatch(string $method, string $path): array
    {
        $upper = strtoupper($method);
        if ($upper === 'GET' && preg_match('#^/users/([^/]*)/reputation/?$#', $path, $m) === 1) {
            return $this->getReputation($m[1] === '' ? null : rawurldecode($m[1]));
        }
        if ($upper === 'GET' && preg_match('#^/users/([^/]*)/badges/?$#', $path, $m) === 1) {
            return $this->getBadges($m[1] === '' ? null : rawurldecode($m[1]));
        }

        return ['status' => 404, 'body' => ['error' => 'Not found.', 'errorKey' => 'resource.error.notFound']];
    }

    public function handle(Request $request): Response
    {
        $result = $this->dispatch($request->method(), $request->getPathInfo());

        return new JsonResponse($result['body'], $result['status']);
    }

    /** @return array<string,mixed>|null */
    private function findScoreRow(string $userId): ?array
    {
        return $this->store()->findOne(self::SCORES_TABLE, [
            ['field' => 'userId', 'operator' => '=', 'value' => $userId],
        ]);
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array{userId:string,score:int,level:int,updatedAt:string}
     */
    private static function rowToScore(array $row): array
    {
        return [
            'userId' => (string) $row['userId'],
            'score' => (int) $row['score'],
            'level' => (int) $row['level'],
            'updatedAt' => self::normalizeIso((string) $row['updatedAt']),
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array{id:string,userId:string,kind:string,delta:int,sourceId:?string,metadata:?array<string,mixed>,createdAt:string}
     */
    private static function rowToEvent(array $row): array
    {
        $metadata = $row['metadata'] ?? null;
        if (is_string($metadata)) {
            $decoded = json_decode($metadata, true);
            $metadata = is_array($decoded) ? $decoded : null;
        } elseif (! is_array($metadata)) {
            $metadata = null;
        }

        return [
            'id' => (string) $row['id'],
            'userId' => (string) $row['userId'],
            'kind' => (string) $row['kind'],
            'delta' => (int) $row['delta'],
            'sourceId' => isset($row['sourceId']) ? (string) $row['sourceId'] : null,
            'metadata' => $metadata,
            'createdAt' => self::normalizeIso((string) $row['createdAt']),
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array{id:string,userId:string,kind:string,awardedAt:string}
     */
    private static function rowToBadge(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'userId' => (string) $row['userId'],
            'kind' => (string) $row['kind'],
            'awardedAt' => self::normalizeIso((string) $row['awardedAt']),
        ];
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }

    private static function normalizeIso(string $value): string
    {
        try {
            return (new DateTimeImmutable($value, new DateTimeZone('UTC')))
                ->setTimezone(new DateTimeZone('UTC'))
                ->format('Y-m-d\TH:i:s.v\Z');
        } catch (Throwable) {
            return $value;
        }
    }
}
