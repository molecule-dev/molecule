<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Throwable;

/**
 * Per-user, per-activity streak resource with pure transition engine,
 * freeze absorption, stale-streak audit, and server-authoritative HTTP routes
 * (`@molecule/api-streak`).
 */
final class StreakResource
{
    public const string TABLE = 'streaks';

    private const int HOUR_MS = 3_600_000;

    private const int DEFAULT_RESET_HOURS = 24;

    private Database $database;

    private I18n $i18n;

    /** @var (Closure(array{activityKind:string,userId:string}):array{reset_after_hours?:int|float,freezes_per_period?:int})|null */
    private ?Closure $configResolver = null;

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
            CREATE TABLE IF NOT EXISTS "streaks" (
              "id" {$uuid},
              "user_id" TEXT NOT NULL,
              "activity_kind" VARCHAR(64) NOT NULL,
              "current_streak" INTEGER NOT NULL DEFAULT 0 CHECK ("current_streak" >= 0),
              "longest_streak" INTEGER NOT NULL DEFAULT 0 CHECK ("longest_streak" >= "current_streak"),
              "last_activity_date" {$ts},
              "freezes_used" INTEGER NOT NULL DEFAULT 0 CHECK ("freezes_used" >= 0),
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now},
              UNIQUE ("user_id", "activity_kind")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_streaks_activity" ON "streaks" ("activity_kind")',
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

    /** @param callable(array{activityKind:string,userId:string}):array{reset_after_hours?:int|float,freezes_per_period?:int} $resolver */
    public function setConfigResolver(callable $resolver): void
    {
        $this->configResolver = Closure::fromCallable($resolver);
    }

    /** @return (Closure(array{activityKind:string,userId:string}):array{reset_after_hours?:int|float,freezes_per_period?:int})|null */
    public function getConfigResolver(): ?Closure
    {
        return $this->configResolver;
    }

    public function clearConfigResolver(): bool
    {
        $existed = $this->configResolver !== null;
        $this->configResolver = null;

        return $existed;
    }

    /**
     * @param  array{activityKind:string,userId:string}  $context
     * @return array{activity_kind:string,reset_after_hours?:int|float,freezes_per_period?:int}
     */
    public function resolveConfig(array $context): array
    {
        $defaults = ['activity_kind' => $context['activityKind']];
        if ($this->configResolver === null) {
            return $defaults;
        }
        try {
            $overrides = ($this->configResolver)($context);
            $out = ['activity_kind' => $context['activityKind']];
            if (isset($overrides['reset_after_hours'])) {
                $out['reset_after_hours'] = $overrides['reset_after_hours'];
            }
            if (isset($overrides['freezes_per_period'])) {
                $out['freezes_per_period'] = $overrides['freezes_per_period'];
            }

            return $out;
        } catch (Throwable $error) {
            $this->bonds->getLogger()->warn('streak config resolver threw; using platform defaults', [
                'activityKind' => $context['activityKind'],
                'userId' => $context['userId'],
                'error' => $error,
            ]);

            return $defaults;
        }
    }

    /**
     * @return array{user_id:string,activity_kind:string,current_streak:int,longest_streak:int,last_activity_date:string,freezes_used:int}
     */
    public static function initialState(string $userId, string $activityKind, DateTimeInterface|string $when): array
    {
        return [
            'user_id' => $userId,
            'activity_kind' => $activityKind,
            'current_streak' => 1,
            'longest_streak' => 1,
            'last_activity_date' => self::toIso($when),
            'freezes_used' => 0,
        ];
    }

    /**
     * Pure streak transition without I/O.
     *
     * @param  array{user_id:string,activity_kind:string,current_streak:int,longest_streak:int,last_activity_date:?string,freezes_used:int}|null  $previous
     * @param  array{activity_kind:string,reset_after_hours?:int|float,freezes_per_period?:int}  $config
     * @return array{state:array{user_id:string,activity_kind:string,current_streak:int,longest_streak:int,last_activity_date:?string,freezes_used:int},freezeConsumed:bool,reset:bool}
     */
    public static function computeStreakUpdate(?array $previous, array $config, DateTimeInterface|string $when): array
    {
        $whenIso = self::toIso($when);
        if ($previous === null || $previous['last_activity_date'] === null) {
            return [
                'state' => self::initialState($previous['user_id'] ?? '', $config['activity_kind'], $whenIso),
                'freezeConsumed' => false,
                'reset' => false,
            ];
        }

        $prevMs = self::toEpochMs($previous['last_activity_date']);
        $whenMs = self::toEpochMs($whenIso);

        if ($whenMs < $prevMs) {
            return [
                'state' => $previous,
                'freezeConsumed' => false,
                'reset' => false,
            ];
        }

        $windowMs = self::resetWindowMs($config);
        $delta = $whenMs - $prevMs;

        if ($delta < $windowMs) {
            return [
                'state' => [...$previous, 'last_activity_date' => $whenIso],
                'freezeConsumed' => false,
                'reset' => false,
            ];
        }

        if ($delta < $windowMs * 2) {
            $nextCurrent = $previous['current_streak'] + 1;

            return [
                'state' => [
                    ...$previous,
                    'current_streak' => $nextCurrent,
                    'longest_streak' => max($previous['longest_streak'], $nextCurrent),
                    'last_activity_date' => $whenIso,
                ],
                'freezeConsumed' => false,
                'reset' => false,
            ];
        }

        $cap = $config['freezes_per_period'] ?? 0;
        if ($cap > 0 && $previous['freezes_used'] < $cap) {
            $nextCurrent = $previous['current_streak'] + 1;

            return [
                'state' => [
                    ...$previous,
                    'current_streak' => $nextCurrent,
                    'longest_streak' => max($previous['longest_streak'], $nextCurrent),
                    'last_activity_date' => $whenIso,
                    'freezes_used' => $previous['freezes_used'] + 1,
                ],
                'freezeConsumed' => true,
                'reset' => false,
            ];
        }

        return [
            'state' => [
                ...$previous,
                'current_streak' => 1,
                'last_activity_date' => $whenIso,
                'freezes_used' => 0,
            ],
            'freezeConsumed' => false,
            'reset' => true,
        ];
    }

    /**
     * Pure manual freeze consumption.
     *
     * @param  array{user_id:string,activity_kind:string,current_streak:int,longest_streak:int,last_activity_date:?string,freezes_used:int}  $previous
     * @param  array{activity_kind:string,reset_after_hours?:int|float,freezes_per_period?:int}  $config
     * @return array{state:array{user_id:string,activity_kind:string,current_streak:int,longest_streak:int,last_activity_date:?string,freezes_used:int},freezeConsumed:bool,reset:bool}
     */
    public static function consumeFreezeUpdate(array $previous, array $config): array
    {
        $cap = $config['freezes_per_period'] ?? 0;
        if ($cap <= 0 || $previous['freezes_used'] >= $cap) {
            return [
                'state' => $previous,
                'freezeConsumed' => false,
                'reset' => false,
            ];
        }

        return [
            'state' => [...$previous, 'freezes_used' => $previous['freezes_used'] + 1],
            'freezeConsumed' => true,
            'reset' => false,
        ];
    }

    /**
     * Pure stale-streak predicate for cron sweepers.
     *
     * @param  array{user_id:string,activity_kind:string,current_streak:int,longest_streak:int,last_activity_date:?string,freezes_used:int}  $state
     * @param  array{activity_kind:string,reset_after_hours?:int|float,freezes_per_period?:int}  $config
     */
    public static function isStale(array $state, array $config, DateTimeInterface|string|null $now = null): bool
    {
        if ($state['last_activity_date'] === null) {
            return false;
        }
        $nowMs = self::toEpochMs($now ?? self::isoNow());
        $lastMs = self::toEpochMs($state['last_activity_date']);

        return ($nowMs - $lastMs) >= self::resetWindowMs($config) * 2;
    }

    /**
     * Persist an activity event and return the updated state + flags.
     *
     * @param  array{activity_kind:string,reset_after_hours?:int|float,freezes_per_period?:int}  $config
     * @return array{state:array{user_id:string,activity_kind:string,current_streak:int,longest_streak:int,last_activity_date:?string,freezes_used:int},freezeConsumed:bool,reset:bool}
     */
    public function recordActivity(string $userId, array $config, DateTimeInterface|string|null $when = null): array
    {
        $whenIso = self::toIso($when ?? self::isoNow());
        $store = $this->database->getStore();
        $row = $this->findRow($userId, $config['activity_kind']);
        $previous = $row !== null ? self::rowToState($row) : null;

        if ($previous !== null) {
            $result = self::computeStreakUpdate($previous, $config, $whenIso);
            $next = $result['state'];
        } else {
            $next = self::initialState($userId, $config['activity_kind'], $whenIso);
            $result = [
                'state' => $next,
                'freezeConsumed' => false,
                'reset' => false,
            ];
        }

        if ($row === null) {
            $store->create(self::TABLE, [
                'user_id' => $next['user_id'],
                'activity_kind' => $next['activity_kind'],
                'current_streak' => $next['current_streak'],
                'longest_streak' => $next['longest_streak'],
                'last_activity_date' => $next['last_activity_date'],
                'freezes_used' => $next['freezes_used'],
            ]);
        } else {
            $store->updateById(self::TABLE, (string) $row['id'], [
                'current_streak' => $next['current_streak'],
                'longest_streak' => $next['longest_streak'],
                'last_activity_date' => $next['last_activity_date'],
                'freezes_used' => $next['freezes_used'],
                'updatedAt' => self::isoNow(),
            ]);
        }

        return $result;
    }

    /**
     * Manually consume one freeze if within the configured cap.
     *
     * @param  array{activity_kind:string,reset_after_hours?:int|float,freezes_per_period?:int}  $config
     * @return array{state:array{user_id:string,activity_kind:string,current_streak:int,longest_streak:int,last_activity_date:?string,freezes_used:int},freezeConsumed:bool,reset:bool}
     */
    public function consumeFreeze(string $userId, array $config): array
    {
        $row = $this->findRow($userId, $config['activity_kind']);
        if ($row === null) {
            return [
                'state' => [
                    'user_id' => $userId,
                    'activity_kind' => $config['activity_kind'],
                    'current_streak' => 0,
                    'longest_streak' => 0,
                    'last_activity_date' => null,
                    'freezes_used' => 0,
                ],
                'freezeConsumed' => false,
                'reset' => false,
            ];
        }

        $previous = self::rowToState($row);
        $result = self::consumeFreezeUpdate($previous, $config);
        if ($result['freezeConsumed']) {
            $this->database->getStore()->updateById(self::TABLE, (string) $row['id'], [
                'freezes_used' => $result['state']['freezes_used'],
                'updatedAt' => self::isoNow(),
            ]);
        }

        return $result;
    }

    /**
     * @return array{user_id:string,activity_kind:string,current_streak:int,longest_streak:int,last_activity_date:?string,freezes_used:int}
     */
    public function getStreak(string $userId, string $activityKind): array
    {
        $row = $this->findRow($userId, $activityKind);
        if ($row !== null) {
            return self::rowToState($row);
        }

        return [
            'user_id' => $userId,
            'activity_kind' => $activityKind,
            'current_streak' => 0,
            'longest_streak' => 0,
            'last_activity_date' => null,
            'freezes_used' => 0,
        ];
    }

    /**
     * Audit a single streak and reset it when stale.
     *
     * @param  array{activity_kind:string,reset_after_hours?:int|float,freezes_per_period?:int}  $config
     */
    public function auditStreak(string $userId, array $config, DateTimeInterface|string|null $now = null): bool
    {
        $row = $this->findRow($userId, $config['activity_kind']);
        if ($row === null) {
            return false;
        }
        $state = self::rowToState($row);
        if (! self::isStale($state, $config, $now)) {
            return false;
        }
        $this->database->getStore()->updateById(self::TABLE, (string) $row['id'], [
            'current_streak' => 0,
            'freezes_used' => 0,
            'updatedAt' => self::isoNow(),
        ]);

        return true;
    }

    /**
     * Dispatch an HTTP request against the streak routes:
     * `POST /streaks/:activityKind`, `GET /streaks/:activityKind`,
     * `POST /streaks/:activityKind/freeze`.
     *
     * Server-authoritative: request body is ignored (clock & config come from server).
     *
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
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

        if (preg_match('#^/streaks/([^/]+)/freeze$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handleFreeze($m[1], $session);
        }
        if (preg_match('#^/streaks/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'POST' => $this->handleRecord($m[1], $session),
                'GET' => $this->handleRead($m[1], $session),
                default => $this->error(404, 'streak.error.notFound', 'Not found'),
            };
        }
        if ($cleanPath === '/streaks' && ($upper === 'POST' || $upper === 'GET')) {
            if (self::sessionUserId($session) === null) {
                return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
            }

            return $this->error(400, 'streak.error.missingActivityKind', 'activity_kind is required');
        }

        return $this->error(404, 'streak.error.notFound', 'Not found');
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleRecord(string $activityKind, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if ($activityKind === '') {
            return $this->error(400, 'streak.error.missingActivityKind', 'activity_kind is required');
        }
        try {
            $config = $this->resolveConfig(['activityKind' => $activityKind, 'userId' => $userId]);

            return ['status' => 200, 'body' => $this->recordActivity($userId, $config)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to record streak activity', [
                'userId' => $userId,
                'activityKind' => $activityKind,
                'error' => $error,
            ]);

            return $this->error(500, 'streak.error.recordFailed', 'Failed to record streak activity');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleRead(string $activityKind, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if ($activityKind === '') {
            return $this->error(400, 'streak.error.missingActivityKind', 'activity_kind is required');
        }
        try {
            return ['status' => 200, 'body' => $this->getStreak($userId, $activityKind)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read streak', [
                'userId' => $userId,
                'activityKind' => $activityKind,
                'error' => $error,
            ]);

            return $this->error(500, 'streak.error.readFailed', 'Failed to read streak');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleFreeze(string $activityKind, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if ($activityKind === '') {
            return $this->error(400, 'streak.error.missingActivityKind', 'activity_kind is required');
        }
        try {
            $config = $this->resolveConfig(['activityKind' => $activityKind, 'userId' => $userId]);

            return ['status' => 200, 'body' => $this->consumeFreeze($userId, $config)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to consume streak freeze', [
                'userId' => $userId,
                'activityKind' => $activityKind,
                'error' => $error,
            ]);

            return $this->error(500, 'streak.error.freezeFailed', 'Failed to consume streak freeze');
        }
    }

    /** @return array<string,mixed>|null */
    private function findRow(string $userId, string $activityKind): ?array
    {
        return $this->database->getStore()->findOne(self::TABLE, [
            ['field' => 'user_id', 'operator' => '=', 'value' => $userId],
            ['field' => 'activity_kind', 'operator' => '=', 'value' => $activityKind],
        ]);
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array{user_id:string,activity_kind:string,current_streak:int,longest_streak:int,last_activity_date:?string,freezes_used:int}
     */
    private static function rowToState(array $row): array
    {
        return [
            'user_id' => (string) $row['user_id'],
            'activity_kind' => (string) $row['activity_kind'],
            'current_streak' => (int) $row['current_streak'],
            'longest_streak' => (int) $row['longest_streak'],
            'last_activity_date' => isset($row['last_activity_date']) && $row['last_activity_date'] !== ''
                ? self::toIso((string) $row['last_activity_date'])
                : null,
            'freezes_used' => (int) $row['freezes_used'],
        ];
    }

    /** @param array{activity_kind:string,reset_after_hours?:int|float,freezes_per_period?:int} $config */
    private static function resetWindowMs(array $config): float
    {
        return ((float) ($config['reset_after_hours'] ?? self::DEFAULT_RESET_HOURS)) * self::HOUR_MS;
    }

    private static function toIso(DateTimeInterface|string $when): string
    {
        if ($when instanceof DateTimeInterface) {
            return DateTimeImmutable::createFromInterface($when)
                ->setTimezone(new DateTimeZone('UTC'))
                ->format('Y-m-d\TH:i:s.v\Z');
        }

        return (new DateTimeImmutable($when))
            ->setTimezone(new DateTimeZone('UTC'))
            ->format('Y-m-d\TH:i:s.v\Z');
    }

    private static function toEpochMs(DateTimeInterface|string $when): float
    {
        $dt = $when instanceof DateTimeInterface
            ? DateTimeImmutable::createFromInterface($when)
            : new DateTimeImmutable($when);
        $sec = (int) $dt->format('U');
        $usec = (int) $dt->format('u');

        return ($sec * 1000.0) + ($usec / 1000.0);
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
