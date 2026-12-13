<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Throwable;

/**
 * Time-series sensor readings resource supporting raw ingestion, bulk ingest,
 * owner-scoped filtering, and 5min/hour/day aggregations
 * (`@molecule/api-resource-readings`).
 */
final class ReadingsResource
{
    public const string TABLE = 'readings';

    /** @var list<string> */
    public const array GRANULARITIES = ['raw', '5min', 'hour', 'day'];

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
        $val = $driver === 'pgsql' ? 'double precision' : 'REAL';
        $json = $driver === 'pgsql' ? 'jsonb' : 'TEXT';

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "readings" (
              "id" {$uuid},
              "owner_id" TEXT NOT NULL,
              "sensor_id" varchar(120) NOT NULL,
              "metric" varchar(80) NOT NULL,
              "value" {$val} NOT NULL,
              "unit" varchar(40),
              "recorded_at" {$ts} NOT NULL DEFAULT {$now},
              "metadata" {$json}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "readings_owner_sensor_metric_index" ON "readings" ("owner_id", "sensor_id", "metric")',
            'CREATE INDEX IF NOT EXISTS "readings_recorded_at_index" ON "readings" ("recorded_at" DESC)',
            'CREATE INDEX IF NOT EXISTS "readings_owner_metric_recorded_at_index" ON "readings" ("owner_id", "metric", "recorded_at" DESC)',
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

    /**
     * Persist a single sensor reading row for the given owner.
     *
     * @param  array{sensor_id:string,metric:string,value:int|float,unit?:?string,recorded_at?:string,metadata?:array<string,mixed>|null}  $data
     * @return array<string,mixed>
     */
    public function ingestReading(string $ownerId, array $data): array
    {
        $meta = $data['metadata'] ?? null;
        $encodedMeta = $meta !== null ? json_encode($meta, JSON_THROW_ON_ERROR) : null;

        $result = $this->database->getStore()->create(self::TABLE, [
            'owner_id' => $ownerId,
            'sensor_id' => $data['sensor_id'],
            'metric' => $data['metric'],
            'value' => (float) $data['value'],
            'unit' => $data['unit'] ?? null,
            'recorded_at' => $data['recorded_at'] ?? self::isoNow(),
            'metadata' => $encodedMeta,
        ]);
        /** @var array<string,mixed> $row */
        $row = $result['data'];

        return self::normalizeRow($row);
    }

    /**
     * Persist multiple sensor readings in sequence, returning the count inserted.
     *
     * @param  list<array{sensor_id:string,metric:string,value:int|float,unit?:?string,recorded_at?:string,metadata?:array<string,mixed>|null}>  $readings
     */
    public function ingestBulk(string $ownerId, array $readings): int
    {
        $n = 0;
        foreach ($readings as $reading) {
            $this->ingestReading($ownerId, $reading);
            $n++;
        }

        return $n;
    }

    /**
     * Fetch raw, unaggregated reading points for an owner.
     *
     * @param  array{sensor_id?:string,metric?:string,from?:string,to?:string,limit?:int}  $opts
     * @return list<array{recorded_at:string,value:int|float,metric:string,sensor_id:string,unit:?string}>
     */
    public function listRawReadings(string $ownerId, array $opts = []): array
    {
        $where = [['field' => 'owner_id', 'operator' => '=', 'value' => $ownerId]];
        if (isset($opts['sensor_id']) && $opts['sensor_id'] !== '') {
            $where[] = ['field' => 'sensor_id', 'operator' => '=', 'value' => $opts['sensor_id']];
        }
        if (isset($opts['metric']) && $opts['metric'] !== '') {
            $where[] = ['field' => 'metric', 'operator' => '=', 'value' => $opts['metric']];
        }
        if (isset($opts['from']) && $opts['from'] !== '') {
            $where[] = ['field' => 'recorded_at', 'operator' => '>=', 'value' => $opts['from']];
        }
        if (isset($opts['to']) && $opts['to'] !== '') {
            $where[] = ['field' => 'recorded_at', 'operator' => '<=', 'value' => $opts['to']];
        }

        $rows = $this->database->getStore()->findMany(self::TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'recorded_at', 'direction' => 'asc']],
            'limit' => $opts['limit'] ?? 1000,
        ]);

        $points = [];
        foreach ($rows as $row) {
            $points[] = [
                'recorded_at' => (string) $row['recorded_at'],
                'value' => self::toJsonNumber($row['value']),
                'metric' => (string) $row['metric'],
                'sensor_id' => (string) $row['sensor_id'],
                'unit' => isset($row['unit']) ? (string) $row['unit'] : null,
            ];
        }

        return $points;
    }

    /**
     * Group readings into 5min, hour, or day time buckets and compute
     * min/max/avg/sum/count per `(bucket_at, metric, sensor_id)`.
     *
     * @param  array{granularity:'5min'|'hour'|'day',sensor_id?:string,metric?:string,from?:string,to?:string,limit?:int}  $opts
     * @return list<array{bucket_at:string,metric:string,sensor_id:string,min:int|float,max:int|float,avg:int|float,sum:int|float,count:int}>
     */
    public function listAggregatedReadings(string $ownerId, array $opts): array
    {
        $granularity = $opts['granularity'];
        $limit = $opts['limit'] ?? 5000;
        $driver = $this->database->hasPool() ? $this->database->getPool()->getDriverName() : 'sqlite';

        if ($driver === 'pgsql') {
            $trunc = match ($granularity) {
                '5min' => "date_trunc('minute', recorded_at) - (extract(minute FROM recorded_at)::int % 5) * interval '1 minute'",
                'hour' => "date_trunc('hour', recorded_at)",
                'day' => "date_trunc('day', recorded_at)",
            };
            $clauses = ['owner_id = ?'];
            $params = [$ownerId];
            if (isset($opts['sensor_id']) && $opts['sensor_id'] !== '') {
                $clauses[] = 'sensor_id = ?';
                $params[] = $opts['sensor_id'];
            }
            if (isset($opts['metric']) && $opts['metric'] !== '') {
                $clauses[] = 'metric = ?';
                $params[] = $opts['metric'];
            }
            if (isset($opts['from']) && $opts['from'] !== '') {
                $clauses[] = 'recorded_at >= ?';
                $params[] = $opts['from'];
            }
            if (isset($opts['to']) && $opts['to'] !== '') {
                $clauses[] = 'recorded_at <= ?';
                $params[] = $opts['to'];
            }
            $whereSql = implode(' AND ', $clauses);
            $sql = <<<SQL
            SELECT
              {$trunc} AS bucket_at,
              metric,
              sensor_id,
              MIN(value) AS min,
              MAX(value) AS max,
              AVG(value) AS avg,
              SUM(value) AS sum,
              COUNT(*) AS count
            FROM readings
            WHERE {$whereSql}
            GROUP BY bucket_at, metric, sensor_id
            ORDER BY bucket_at ASC
            LIMIT {$limit}
            SQL;
            $result = $this->database->query($sql, $params);
            $out = [];
            foreach ($result['rows'] as $row) {
                $out[] = [
                    'bucket_at' => (string) $row['bucket_at'],
                    'metric' => (string) $row['metric'],
                    'sensor_id' => (string) $row['sensor_id'],
                    'min' => self::toJsonNumber($row['min']),
                    'max' => self::toJsonNumber($row['max']),
                    'avg' => self::toJsonNumber($row['avg']),
                    'sum' => self::toJsonNumber($row['sum']),
                    'count' => (int) $row['count'],
                ];
            }

            return $out;
        }

        // SQLite / DataStore-portable bucketing with exact UTC truncation
        $where = [['field' => 'owner_id', 'operator' => '=', 'value' => $ownerId]];
        if (isset($opts['sensor_id']) && $opts['sensor_id'] !== '') {
            $where[] = ['field' => 'sensor_id', 'operator' => '=', 'value' => $opts['sensor_id']];
        }
        if (isset($opts['metric']) && $opts['metric'] !== '') {
            $where[] = ['field' => 'metric', 'operator' => '=', 'value' => $opts['metric']];
        }
        if (isset($opts['from']) && $opts['from'] !== '') {
            $where[] = ['field' => 'recorded_at', 'operator' => '>=', 'value' => $opts['from']];
        }
        if (isset($opts['to']) && $opts['to'] !== '') {
            $where[] = ['field' => 'recorded_at', 'operator' => '<=', 'value' => $opts['to']];
        }

        $rows = $this->database->getStore()->findMany(self::TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'recorded_at', 'direction' => 'asc']],
        ]);

        /** @var array<string,array{bucket_at:string,metric:string,sensor_id:string,min:float,max:float,sum:float,count:int}> $buckets */
        $buckets = [];
        foreach ($rows as $row) {
            $bucketAt = self::truncateTimestamp((string) $row['recorded_at'], $granularity);
            $metric = (string) $row['metric'];
            $sensorId = (string) $row['sensor_id'];
            $val = (float) $row['value'];
            $key = "{$bucketAt}\0{$metric}\0{$sensorId}";
            if (! isset($buckets[$key])) {
                $buckets[$key] = [
                    'bucket_at' => $bucketAt,
                    'metric' => $metric,
                    'sensor_id' => $sensorId,
                    'min' => $val,
                    'max' => $val,
                    'sum' => $val,
                    'count' => 1,
                ];
            } else {
                $buckets[$key]['min'] = min($buckets[$key]['min'], $val);
                $buckets[$key]['max'] = max($buckets[$key]['max'], $val);
                $buckets[$key]['sum'] += $val;
                $buckets[$key]['count']++;
            }
        }

        $list = array_values($buckets);
        usort($list, static function (array $a, array $b): int {
            return strcmp($a['bucket_at'], $b['bucket_at'])
                ?: strcmp($a['metric'], $b['metric'])
                ?: strcmp($a['sensor_id'], $b['sensor_id']);
        });

        $list = array_slice($list, 0, $limit);
        $out = [];
        foreach ($list as $b) {
            $avg = $b['sum'] / $b['count'];
            $out[] = [
                'bucket_at' => $b['bucket_at'],
                'metric' => $b['metric'],
                'sensor_id' => $b['sensor_id'],
                'min' => self::toJsonNumber($b['min']),
                'max' => self::toJsonNumber($b['max']),
                'avg' => self::toJsonNumber($avg),
                'sum' => self::toJsonNumber($b['sum']),
                'count' => $b['count'],
            ];
        }

        return $out;
    }

    public function countReadings(string $ownerId): int
    {
        return $this->database->getStore()->count(self::TABLE, [
            ['field' => 'owner_id', 'operator' => '=', 'value' => $ownerId],
        ]);
    }

    /**
     * Dispatch an HTTP request against the readings router (`POST /`, `POST /bulk`, `GET /`).
     * Accepts optional `/readings` prefix.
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
        if (str_starts_with($cleanPath, '/readings')) {
            $cleanPath = substr($cleanPath, 9);
            if ($cleanPath === '') {
                $cleanPath = '/';
            }
        }

        if ($cleanPath === '/' && $upper === 'POST') {
            return $this->handleCreate($body, $session);
        }
        if ($cleanPath === '/bulk' && $upper === 'POST') {
            return $this->handleBulk($body, $session);
        }
        if ($cleanPath === '/' && $upper === 'GET') {
            return $this->handleList($query, $session);
        }

        return ['status' => 404, 'body' => ['error' => 'Not found']];
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreate(array $body, ?array $session): array
    {
        $validated = self::validateReading($body);
        if ($validated['error'] !== null) {
            return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => $validated['error']]];
        }

        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
        }

        /** @var array{sensor_id:string,metric:string,value:int|float,unit?:?string,recorded_at?:string,metadata?:array<string,mixed>|null} $data */
        $data = $validated['data'];

        return ['status' => 201, 'body' => $this->ingestReading($userId, $data)];
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleBulk(array $body, ?array $session): array
    {
        if (! isset($body['readings']) || ! is_array($body['readings']) || ! array_is_list($body['readings'])) {
            return ['status' => 400, 'body' => ['error' => 'Validation failed']];
        }
        $count = count($body['readings']);
        if ($count < 1 || $count > 10_000) {
            return ['status' => 400, 'body' => ['error' => 'Validation failed']];
        }
        /** @var list<array{sensor_id:string,metric:string,value:int|float,unit?:?string,recorded_at?:string,metadata?:array<string,mixed>|null}> $items */
        $items = [];
        foreach ($body['readings'] as $entry) {
            if (! is_array($entry)) {
                return ['status' => 400, 'body' => ['error' => 'Validation failed']];
            }
            $validated = self::validateReading($entry);
            if ($validated['error'] !== null) {
                return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => $validated['error']]];
            }
            /** @var array{sensor_id:string,metric:string,value:int|float,unit?:?string,recorded_at?:string,metadata?:array<string,mixed>|null} $data */
            $data = $validated['data'];
            $items[] = $data;
        }

        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
        }

        $inserted = $this->ingestBulk($userId, $items);

        return ['status' => 201, 'body' => ['inserted' => $inserted]];
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleList(array $query, ?array $session): array
    {
        $granularity = 'raw';
        if (array_key_exists('granularity', $query) && $query['granularity'] !== null) {
            if (! is_string($query['granularity']) || ! in_array($query['granularity'], self::GRANULARITIES, true)) {
                return ['status' => 400, 'body' => ['error' => 'Validation failed']];
            }
            $granularity = $query['granularity'];
        }
        foreach (['from', 'to'] as $tsField) {
            if (array_key_exists($tsField, $query) && $query[$tsField] !== null) {
                if (! is_string($query[$tsField]) || ! self::isValidTimestamp($query[$tsField])) {
                    return ['status' => 400, 'body' => ['error' => 'Validation failed']];
                }
            }
        }
        $limit = null;
        if (array_key_exists('limit', $query) && $query['limit'] !== null) {
            $raw = $query['limit'];
            if (is_int($raw)) {
                $limit = $raw;
            } elseif (is_string($raw) && preg_match('/^\d+$/', $raw) === 1) {
                $limit = (int) $raw;
            } else {
                return ['status' => 400, 'body' => ['error' => 'Validation failed']];
            }
            if ($limit < 1 || $limit > 10_000) {
                return ['status' => 400, 'body' => ['error' => 'Validation failed']];
            }
        }
        foreach (['sensor_id', 'metric'] as $strField) {
            if (array_key_exists($strField, $query) && $query[$strField] !== null && ! is_string($query[$strField])) {
                return ['status' => 400, 'body' => ['error' => 'Validation failed']];
            }
        }

        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return ['status' => 401, 'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])]];
        }

        $common = [];
        if (isset($query['sensor_id']) && is_string($query['sensor_id'])) {
            $common['sensor_id'] = $query['sensor_id'];
        }
        if (isset($query['metric']) && is_string($query['metric'])) {
            $common['metric'] = $query['metric'];
        }
        if (isset($query['from']) && is_string($query['from'])) {
            $common['from'] = $query['from'];
        }
        if (isset($query['to']) && is_string($query['to'])) {
            $common['to'] = $query['to'];
        }
        if ($limit !== null) {
            $common['limit'] = $limit;
        }

        if ($granularity === 'raw') {
            return ['status' => 200, 'body' => $this->listRawReadings($userId, $common)];
        }

        /** @var '5min'|'hour'|'day' $aggGranularity */
        $aggGranularity = $granularity;

        return ['status' => 200, 'body' => $this->listAggregatedReadings($userId, [...$common, 'granularity' => $aggGranularity])];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,error:?string}
     */
    private static function validateReading(array $body): array
    {
        if (! isset($body['sensor_id']) || ! is_string($body['sensor_id']) || mb_strlen($body['sensor_id']) < 1 || mb_strlen($body['sensor_id']) > 120) {
            return ['data' => [], 'error' => 'sensor_id must be a string (1..120)'];
        }
        if (! isset($body['metric']) || ! is_string($body['metric']) || mb_strlen($body['metric']) < 1 || mb_strlen($body['metric']) > 80) {
            return ['data' => [], 'error' => 'metric must be a string (1..80)'];
        }
        if (! array_key_exists('value', $body) || (! is_int($body['value']) && ! is_float($body['value'])) || ! is_finite((float) $body['value'])) {
            return ['data' => [], 'error' => 'value must be a finite number'];
        }

        $out = [
            'sensor_id' => $body['sensor_id'],
            'metric' => $body['metric'],
            'value' => $body['value'],
        ];

        if (array_key_exists('unit', $body)) {
            if ($body['unit'] !== null && (! is_string($body['unit']) || mb_strlen($body['unit']) > 40)) {
                return ['data' => [], 'error' => 'unit must be string (<=40) or null'];
            }
            $out['unit'] = $body['unit'];
        }
        if (array_key_exists('recorded_at', $body)) {
            if (! is_string($body['recorded_at']) || ! self::isValidTimestamp($body['recorded_at'])) {
                return ['data' => [], 'error' => 'Invalid timestamp'];
            }
            $out['recorded_at'] = $body['recorded_at'];
        }
        if (array_key_exists('metadata', $body)) {
            if (! is_array($body['metadata']) || (array_is_list($body['metadata']) && $body['metadata'] !== [])) {
                return ['data' => [], 'error' => 'metadata must be an object'];
            }
            $out['metadata'] = $body['metadata'];
        }

        return ['data' => $out, 'error' => null];
    }

    public static function isValidTimestamp(string $value): bool
    {
        if ($value === '') {
            return false;
        }
        if (preg_match('/^(\d{4})-(\d{2})-(\d{2})$/', $value, $m) === 1) {
            return checkdate((int) $m[2], (int) $m[3], (int) $m[1]);
        }
        // Reject calendar-invalid ISO dates like 2025-02-29T00:00:00Z
        if (preg_match('/^(\d{4})-(\d{2})-(\d{2})[T ]/', $value, $m) === 1) {
            if (! checkdate((int) $m[2], (int) $m[3], (int) $m[1])) {
                return false;
            }
        }
        try {
            $dt = new DateTimeImmutable($value);
            $ts = $dt->getTimestamp();

            return abs($ts) <= 8_640_000_000_000;
        } catch (Throwable) {
            return false;
        }
    }

    /** @param '5min'|'hour'|'day' $granularity */
    private static function truncateTimestamp(string $iso, string $granularity): string
    {
        $dt = (new DateTimeImmutable($iso))->setTimezone(new DateTimeZone('UTC'));

        return match ($granularity) {
            'day' => $dt->format('Y-m-d').'T00:00:00.000Z',
            'hour' => $dt->format('Y-m-d\TH').':00:00.000Z',
            '5min' => sprintf(
                '%s:%02d:00.000Z',
                $dt->format('Y-m-d\TH'),
                (int) (floor(((int) $dt->format('i')) / 5) * 5),
            ),
        };
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeRow(array $row): array
    {
        $meta = $row['metadata'] ?? null;
        if (is_string($meta)) {
            $decoded = json_decode($meta, true);
            $meta = is_array($decoded) ? $decoded : null;
        }

        return [
            'id' => (string) $row['id'],
            'owner_id' => (string) $row['owner_id'],
            'sensor_id' => (string) $row['sensor_id'],
            'metric' => (string) $row['metric'],
            'value' => self::toJsonNumber($row['value']),
            'unit' => isset($row['unit']) ? (string) $row['unit'] : null,
            'recorded_at' => (string) $row['recorded_at'],
            'metadata' => is_array($meta) ? $meta : null,
        ];
    }

    private static function toJsonNumber(mixed $value): int|float
    {
        $f = (float) $value;

        return floor($f) === $f && abs($f) <= (float) PHP_INT_MAX ? (int) $f : $f;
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
