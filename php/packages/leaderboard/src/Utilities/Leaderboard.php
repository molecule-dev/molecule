<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use InvalidArgumentException;
use LogicException;
use Molecule\Core\DataStore;

/**
 * Generic ranked-aggregate leaderboard engine and DataStore-backed persistence service.
 *
 * @phpstan-type CustomWindow array{start:DateTimeInterface,end:DateTimeInterface}
 * @phpstan-type ResolvedWindow array{start:?DateTimeImmutable,end:?DateTimeImmutable}
 * @phpstan-type LeaderboardEntry array{user_id:string,rank:int,score:int|float,tied?:bool}
 * @phpstan-type LeaderboardEvent array{user_id:string,value:int|float,when:DateTimeInterface|string,scopeKey?:?string}
 * @phpstan-type LeaderboardOptions array{metric:string,window:string|CustomWindow,limit?:?int,offset?:?int,scopeKey?:?string,tieBreak?:string,now?:?DateTimeInterface}
 */
final readonly class Leaderboard
{
    public const string EVENTS_TABLE = 'leaderboard_events';

    public const string ROLLUPS_TABLE = 'leaderboard_rollups';

    public function __construct(private ?DataStore $store = null) {}

    /**
     * Resolve a named window (`daily`, `weekly`, `monthly`, `all-time`) or custom `[start, end)` window.
     *
     * @param  string|array<string,mixed>  $window
     * @return ResolvedWindow
     */
    public static function resolveWindow(string|array $window, ?DateTimeInterface $now = null): array
    {
        if (is_array($window)) {
            $start = $window['start'] ?? null;
            $end = $window['end'] ?? null;
            if (! $start instanceof DateTimeInterface) {
                throw new InvalidArgumentException('CustomWindow.start must be a valid Date');
            }
            if (! $end instanceof DateTimeInterface) {
                throw new InvalidArgumentException('CustomWindow.end must be a valid Date');
            }
            $startUtc = self::toUtc($start);
            $endUtc = self::toUtc($end);
            if (self::epochMs($endUtc) <= self::epochMs($startUtc)) {
                throw new InvalidArgumentException('CustomWindow.end must be strictly after start');
            }

            return ['start' => $startUtc, 'end' => $endUtc];
        }

        $ref = self::toUtc($now ?? new DateTimeImmutable('now', new DateTimeZone('UTC')));

        return match ($window) {
            'daily' => (static function (DateTimeImmutable $d): array {
                $start = $d->setTime(0, 0, 0, 0);

                return ['start' => $start, 'end' => $start->modify('+1 day')];
            })($ref),
            'weekly' => (static function (DateTimeImmutable $d): array {
                $day = (int) $d->format('w'); // 0 = Sun, 1 = Mon, ...
                $isoOffsetFromMon = ($day + 6) % 7;
                $start = $d->setTime(0, 0, 0, 0)->modify("-{$isoOffsetFromMon} days");

                return ['start' => $start, 'end' => $start->modify('+7 days')];
            })($ref),
            'monthly' => (static function (DateTimeImmutable $d): array {
                $year = (int) $d->format('Y');
                $month = (int) $d->format('n');
                $start = (new DateTimeImmutable('now', new DateTimeZone('UTC')))
                    ->setDate($year, $month, 1)
                    ->setTime(0, 0, 0, 0);

                return ['start' => $start, 'end' => $start->modify('+1 month')];
            })($ref),
            'all-time' => ['start' => null, 'end' => null],
            default => throw new InvalidArgumentException("Unknown window: {$window}"),
        };
    }

    /**
     * Returns true when `$when` falls inside `[resolved.start, resolved.end)`.
     *
     * @param  ResolvedWindow  $resolved
     */
    public static function isInWindow(DateTimeInterface $when, array $resolved): bool
    {
        $ts = self::epochMs($when);
        if ($resolved['start'] !== null && $ts < self::epochMs($resolved['start'])) {
            return false;
        }
        if ($resolved['end'] !== null && $ts >= self::epochMs($resolved['end'])) {
            return false;
        }

        return true;
    }

    /**
     * Pure leaderboard aggregator with competition ranking (`1, 2, 2, 4`), tie-breaks, and pagination.
     *
     * @param  array{events:list<LeaderboardEvent>,options:LeaderboardOptions,aggregation?:string}  $input
     * @return list<LeaderboardEntry>
     */
    public static function computeLeaderboard(array $input): array
    {
        $events = $input['events'];
        $options = $input['options'];
        $aggregation = $input['aggregation'] ?? 'sum';
        $tieBreak = $options['tieBreak'] ?? 'none';
        $now = $options['now'] ?? null;
        $resolved = self::resolveWindow($options['window'], $now);
        $scopeKey = $options['scopeKey'] ?? null;

        /** @var array<string,array{user_id:string,score:int|float,count:int,earliest:int,latest:int,latestValue:int|float}> $buckets */
        $buckets = [];

        foreach ($events as $event) {
            $eventScope = $event['scopeKey'] ?? null;
            if ($scopeKey === null) {
                if ($eventScope !== null) {
                    continue;
                }
            } elseif ($eventScope !== $scopeKey) {
                continue;
            }

            $when = $event['when'] instanceof DateTimeInterface
                ? self::toUtc($event['when'])
                : new DateTimeImmutable($event['when'], new DateTimeZone('UTC'));

            if (! self::isInWindow($when, $resolved)) {
                continue;
            }

            $ts = self::epochMs($when);
            $userId = $event['user_id'];
            $value = self::normalizeNumber($event['value']);

            if (! isset($buckets[$userId])) {
                $buckets[$userId] = [
                    'user_id' => $userId,
                    'score' => $aggregation === 'count' ? 1 : $value,
                    'count' => 1,
                    'earliest' => $ts,
                    'latest' => $ts,
                    'latestValue' => $value,
                ];

                continue;
            }

            $buckets[$userId]['count']++;
            if ($ts < $buckets[$userId]['earliest']) {
                $buckets[$userId]['earliest'] = $ts;
            }
            if ($ts >= $buckets[$userId]['latest']) {
                $buckets[$userId]['latest'] = $ts;
                $buckets[$userId]['latestValue'] = $value;
            }

            switch ($aggregation) {
                case 'sum':
                    $buckets[$userId]['score'] = self::normalizeNumber($buckets[$userId]['score'] + $value);
                    break;
                case 'max':
                    if ($value > $buckets[$userId]['score']) {
                        $buckets[$userId]['score'] = $value;
                    }
                    break;
                case 'count':
                    $buckets[$userId]['score'] = $buckets[$userId]['count'];
                    break;
                case 'latest':
                    $buckets[$userId]['score'] = $buckets[$userId]['latestValue'];
                    break;
            }
        }

        $sorted = array_values($buckets);
        usort($sorted, static function (array $a, array $b) use ($tieBreak): int {
            if ((float) $b['score'] !== (float) $a['score']) {
                return (float) $b['score'] <=> (float) $a['score'];
            }

            return match ($tieBreak) {
                'earliest' => $a['earliest'] <=> $b['earliest'],
                'user_id' => strcmp($a['user_id'], $b['user_id']),
                default => 0,
            };
        });

        /** @var list<LeaderboardEntry> $ranked */
        $ranked = [];
        $lastScore = null;
        $lastRank = 0;

        foreach ($sorted as $i => $bucket) {
            if ($lastScore !== null && (float) $bucket['score'] === $lastScore) {
                $rank = $lastRank;
            } else {
                $rank = $i + 1;
                $lastScore = (float) $bucket['score'];
                $lastRank = $rank;
            }
            $ranked[] = [
                'user_id' => $bucket['user_id'],
                'rank' => $rank,
                'score' => $bucket['score'],
            ];
        }

        /** @var array<int,int> $rankCounts */
        $rankCounts = [];
        foreach ($ranked as $entry) {
            $rankCounts[$entry['rank']] = ($rankCounts[$entry['rank']] ?? 0) + 1;
        }
        foreach ($ranked as $idx => $entry) {
            if (($rankCounts[$entry['rank']] ?? 0) > 1) {
                $ranked[$idx]['tied'] = true;
            }
        }

        return self::paginate($ranked, $options);
    }

    /**
     * Records a single metric event for a user.
     */
    public function recordMetric(
        string $userId,
        string $metric,
        int|float $value,
        ?DateTimeInterface $when = null,
        ?string $scopeKey = null,
    ): void {
        if (! is_finite((float) $value)) {
            throw new InvalidArgumentException('recordMetric value must be finite, got '.(string) $value);
        }

        $ts = self::formatIso($when ?? new DateTimeImmutable('now', new DateTimeZone('UTC')));
        $this->requireStore()->create(self::EVENTS_TABLE, [
            'user_id' => $userId,
            'metric' => $metric,
            'value' => $value,
            'scope_key' => $scopeKey,
            'occurred_at' => $ts,
        ]);
    }

    /**
     * Reads events relevant to `$options` from the bonded DataStore and ranks them.
     *
     * @param  LeaderboardOptions  $options
     * @return list<LeaderboardEntry>
     */
    public function getLeaderboard(array $options, string $aggregation = 'sum'): array
    {
        $events = $this->fetchEvents($options);

        return self::computeLeaderboard([
            'events' => $events,
            'options' => $options,
            'aggregation' => $aggregation,
        ]);
    }

    /**
     * Computes a full leaderboard and persists ranked rows into `leaderboard_rollups`.
     *
     * @param  LeaderboardOptions  $options
     * @return list<LeaderboardEntry>
     */
    public function rollupLeaderboard(array $options, string $aggregation = 'sum'): array
    {
        $fullBoardOpts = $options;
        unset($fullBoardOpts['limit']);
        $fullBoardOpts['offset'] = 0;

        $events = $this->fetchEvents($fullBoardOpts);
        $ranked = self::computeLeaderboard([
            'events' => $events,
            'options' => $fullBoardOpts,
            'aggregation' => $aggregation,
        ]);

        $resolved = self::resolveWindow($options['window'], $options['now'] ?? null);
        $windowKind = is_string($options['window']) ? $options['window'] : 'custom';
        $windowStart = $resolved['start'] !== null
            ? self::formatIso($resolved['start'])
            : '1970-01-01T00:00:00.000Z';
        $windowEnd = $resolved['end'] !== null
            ? self::formatIso($resolved['end'])
            : '+275760-09-13T00:00:00.000Z';
        $scopeKey = $options['scopeKey'] ?? null;

        $rollupWhere = [
            ['field' => 'metric', 'operator' => '=', 'value' => $options['metric']],
            ['field' => 'window_kind', 'operator' => '=', 'value' => $windowKind],
            ['field' => 'window_start', 'operator' => '=', 'value' => $windowStart],
            $scopeKey === null
                ? ['field' => 'scope_key', 'operator' => 'is_null']
                : ['field' => 'scope_key', 'operator' => '=', 'value' => $scopeKey],
        ];
        $store = $this->requireStore();
        $store->deleteMany(self::ROLLUPS_TABLE, $rollupWhere);

        foreach ($ranked as $entry) {
            $store->create(self::ROLLUPS_TABLE, [
                'metric' => $options['metric'],
                'window_kind' => $windowKind,
                'window_start' => $windowStart,
                'window_end' => $windowEnd,
                'scope_key' => $scopeKey,
                'user_id' => $entry['user_id'],
                'score' => $entry['score'],
                'rank' => $entry['rank'],
            ]);
        }

        return $ranked;
    }

    /**
     * Bulk delete events for a metric (and optional scope).
     */
    public function deleteEvents(string $metric, ?string $scopeKey = null): void
    {
        $where = [['field' => 'metric', 'operator' => '=', 'value' => $metric]];
        if ($scopeKey !== null) {
            $where[] = ['field' => 'scope_key', 'operator' => '=', 'value' => $scopeKey];
        }
        $this->requireStore()->deleteMany(self::EVENTS_TABLE, $where);
    }

    /**
     * @param  LeaderboardOptions  $options
     * @return list<LeaderboardEvent>
     */
    private function fetchEvents(array $options): array
    {
        $resolved = self::resolveWindow($options['window'], $options['now'] ?? null);
        $where = [['field' => 'metric', 'operator' => '=', 'value' => $options['metric']]];
        if ($resolved['start'] !== null) {
            $where[] = ['field' => 'occurred_at', 'operator' => '>=', 'value' => self::formatIso($resolved['start'])];
        }
        if ($resolved['end'] !== null) {
            $where[] = ['field' => 'occurred_at', 'operator' => '<', 'value' => self::formatIso($resolved['end'])];
        }
        $scopeKey = $options['scopeKey'] ?? null;
        if ($scopeKey !== null) {
            $where[] = ['field' => 'scope_key', 'operator' => '=', 'value' => $scopeKey];
        } else {
            $where[] = ['field' => 'scope_key', 'operator' => 'is_null'];
        }

        $rows = $this->requireStore()->findMany(self::EVENTS_TABLE, ['where' => $where]);
        $events = [];
        foreach ($rows as $row) {
            $event = [
                'user_id' => (string) $row['user_id'],
                'value' => self::normalizeNumber(is_numeric($row['value']) ? (float) $row['value'] : 0.0),
                'when' => new DateTimeImmutable((string) $row['occurred_at'], new DateTimeZone('UTC')),
            ];
            if (isset($row['scope_key']) && is_string($row['scope_key'])) {
                $event['scopeKey'] = $row['scope_key'];
            }
            $events[] = $event;
        }

        return $events;
    }

    /**
     * @param  list<LeaderboardEntry>  $ranked
     * @param  LeaderboardOptions  $options
     * @return list<LeaderboardEntry>
     */
    private static function paginate(array $ranked, array $options): array
    {
        $offset = max(0, (int) ($options['offset'] ?? 0));
        if (! array_key_exists('limit', $options) || $options['limit'] === null) {
            return array_slice($ranked, $offset);
        }
        $limit = $options['limit'];
        if ($limit < 0) {
            throw new InvalidArgumentException("limit must be a non-negative integer, got {$limit}");
        }

        return array_slice($ranked, $offset, $limit);
    }

    private function requireStore(): DataStore
    {
        if ($this->store === null) {
            throw new LogicException('DataStore not configured on Leaderboard.');
        }

        return $this->store;
    }

    private static function toUtc(DateTimeInterface $date): DateTimeImmutable
    {
        return DateTimeImmutable::createFromInterface($date)->setTimezone(new DateTimeZone('UTC'));
    }

    private static function formatIso(DateTimeInterface $date): string
    {
        return self::toUtc($date)->format('Y-m-d\TH:i:s.v\Z');
    }

    private static function epochMs(DateTimeInterface $date): int
    {
        $utc = self::toUtc($date);

        return ((int) $utc->format('U')) * 1000 + (int) $utc->format('v');
    }

    private static function normalizeNumber(int|float $n): int|float
    {
        if (is_int($n)) {
            return $n;
        }
        if (is_finite($n) && floor($n) === $n && $n >= PHP_INT_MIN && $n <= PHP_INT_MAX) {
            return (int) $n;
        }

        return $n;
    }
}
