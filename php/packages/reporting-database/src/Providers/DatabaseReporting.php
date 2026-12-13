<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Throwable;

final class DatabaseReporting
{
    private string $tablePrefix;

    private int $maxRows;

    /**
     * @param  Database|Bonds|callable(string,list<mixed>):array{rows:list<array<string,mixed>>,rowCount?:int}  $db
     * @param  array{tablePrefix?:string,maxRows?:int}  $options
     */
    public function __construct(
        private readonly mixed $db,
        array $options = [],
    ) {
        $this->tablePrefix = $options['tablePrefix'] ?? '_reporting_';
        $this->maxRows = $options['maxRows'] ?? 10000;
    }

    /**
     * @param  array<string,mixed>  $q
     * @return array{rows:list<array<string,mixed>>,total:int}
     */
    public function aggregate(array $q): array
    {
        $dataQuery = ReportingQueryBuilder::buildAggregateSQL($q, $this->maxRows);
        $countQuery = ReportingQueryBuilder::buildAggregateCountSQL($q);

        $dataResult = $this->runQuery($dataQuery['sql'], $dataQuery['params']);
        $countResult = $this->runQuery($countQuery['sql'], $countQuery['params']);
        $totalRaw = $countResult['rows'][0]['total'] ?? '0';

        return [
            'rows' => $dataResult['rows'],
            'total' => is_numeric($totalRaw) ? (int) $totalRaw : 0,
        ];
    }

    /**
     * @param  array<string,mixed>  $q
     * @return array{points:list<array{date:string,values:array<string,int|float>}>,interval:string}
     */
    public function timeSeries(array $q): array
    {
        $built = ReportingQueryBuilder::buildTimeSeriesSQL($q);
        $result = $this->runQuery($built['sql'], $built['params']);
        $points = [];
        foreach ($result['rows'] as $row) {
            $dateVal = $row['date'] ?? '';
            $dateStr = $dateVal instanceof DateTimeInterface
                ? (new DateTimeImmutable('@'.$dateVal->getTimestamp()))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.000\Z')
                : (is_scalar($dateVal) ? (string) $dateVal : '');
            $values = [];
            foreach ($row as $k => $v) {
                if ($k === 'date') {
                    continue;
                }
                if (is_int($v) || is_float($v)) {
                    $values[(string) $k] = $v;
                } elseif (is_numeric($v)) {
                    $f = (float) $v;
                    $values[(string) $k] = floor($f) === $f ? (int) $f : $f;
                } else {
                    $values[(string) $k] = 0;
                }
            }
            $points[] = ['date' => $dateStr, 'values' => $values];
        }

        return [
            'points' => $points,
            'interval' => is_string($q['interval'] ?? null) ? $q['interval'] : 'day',
        ];
    }

    /** @param array<string,mixed> $q */
    public function export(array $q, string $format): string
    {
        if (array_key_exists('dateField', $q)) {
            $result = $this->timeSeries($q);
            $rows = [];
            foreach ($result['points'] as $p) {
                $rows[] = array_merge(['date' => $p['date']], $p['values']);
            }

            return self::formatExport($rows, $format);
        }
        $dataQuery = ReportingQueryBuilder::buildAggregateSQL($q, $this->maxRows);
        $result = $this->runQuery($dataQuery['sql'], $dataQuery['params']);

        return self::formatExport($result['rows'], $format);
    }

    /** @param array<string,mixed> $report */
    public function schedule(array $report): string
    {
        $this->ensureSchedulesTable();
        $id = self::uuid4();
        $table = $this->schedulesTable();
        $this->runQuery(
            "INSERT INTO \"{$table}\" (\"id\", \"name\", \"query\", \"format\", \"schedule\", \"recipients\")\n         VALUES (\$1, \$2, \$3, \$4, \$5, \$6)",
            [
                $id,
                is_string($report['name'] ?? null) ? $report['name'] : '',
                json_encode($report['query'] ?? [], JSON_THROW_ON_ERROR),
                is_string($report['format'] ?? null) ? $report['format'] : 'csv',
                is_string($report['schedule'] ?? null) ? $report['schedule'] : '',
                isset($report['recipients']) ? json_encode($report['recipients'], JSON_THROW_ON_ERROR) : null,
            ],
        );

        return $id;
    }

    public function cancelSchedule(string $scheduleId): void
    {
        $this->ensureSchedulesTable();
        $table = $this->schedulesTable();
        $this->runQuery("DELETE FROM \"{$table}\" WHERE \"id\" = \$1", [$scheduleId]);
    }

    /** @return list<array<string,mixed>> */
    public function listSchedules(): array
    {
        $this->ensureSchedulesTable();
        $table = $this->schedulesTable();
        $res = $this->runQuery(
            "SELECT \"id\", \"name\", \"query\", \"format\", \"schedule\", \"recipients\", \"created_at\", \"last_run_at\"\n       FROM \"{$table}\" ORDER BY \"created_at\" ASC",
            [],
        );
        $out = [];
        foreach ($res['rows'] as $row) {
            $out[] = self::toStoredSchedule($row);
        }

        return $out;
    }

    /**
     * @param  callable(array<string,mixed>):mixed  $deliver
     * @param  array{now?:DateTimeInterface,isDue?:callable(array<string,mixed>,DateTimeInterface):bool}  $runOptions
     * @return array{delivered:list<string>,skipped:list<string>,failed:list<array{id:string,error:string}>}
     */
    public function runDueReports(callable $deliver, array $runOptions = []): array
    {
        $now = $runOptions['now'] ?? new DateTimeImmutable('now', new DateTimeZone('UTC'));
        $isDue = $runOptions['isDue'] ?? static fn (array $s, DateTimeInterface $n): bool => ReportingScheduler::isScheduleDue(
            [
                'schedule' => is_string($s['schedule'] ?? null) ? $s['schedule'] : '',
                'lastRunAt' => is_string($s['lastRunAt'] ?? null) ? $s['lastRunAt'] : null,
            ],
            $n,
        );
        $table = $this->schedulesTable();
        $schedules = $this->listSchedules();
        $delivered = [];
        $skipped = [];
        $failed = [];
        $nowIso = (new DateTimeImmutable('@'.$now->getTimestamp()))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.000\Z');

        foreach ($schedules as $schedule) {
            $id = is_string($schedule['id'] ?? null) ? $schedule['id'] : '';
            if (! $isDue($schedule, $now)) {
                $skipped[] = $id;

                continue;
            }
            try {
                $queryDef = is_array($schedule['query'] ?? null) ? $schedule['query'] : [];
                $format = is_string($schedule['format'] ?? null) ? $schedule['format'] : 'csv';
                $data = $this->export($queryDef, $format);
                $deliver([
                    'schedule' => $schedule,
                    'data' => $data,
                    'recipients' => $schedule['recipients'] ?? [],
                    'format' => $format,
                ]);
                $this->runQuery("UPDATE \"{$table}\" SET \"last_run_at\" = \$1 WHERE \"id\" = \$2", [$nowIso, $id]);
                $delivered[] = $id;
            } catch (Throwable $error) {
                $failed[] = ['id' => $id, 'error' => $error->getMessage()];
            }
        }

        return ['delivered' => $delivered, 'skipped' => $skipped, 'failed' => $failed];
    }

    private function schedulesTable(): string
    {
        return ReportingQueryBuilder::sanitizeIdentifier($this->tablePrefix).'schedules';
    }

    private function ensureSchedulesTable(): void
    {
        $table = $this->schedulesTable();
        $this->runQuery(
            "CREATE TABLE IF NOT EXISTS \"{$table}\" (\n      \"id\" TEXT PRIMARY KEY,\n      \"name\" TEXT NOT NULL,\n      \"query\" JSONB NOT NULL,\n      \"format\" TEXT NOT NULL,\n      \"schedule\" TEXT NOT NULL,\n      \"recipients\" JSONB,\n      \"created_at\" TIMESTAMPTZ DEFAULT NOW(),\n      \"last_run_at\" TIMESTAMPTZ\n    )",
            [],
        );
        $this->runQuery("ALTER TABLE \"{$table}\" ADD COLUMN IF NOT EXISTS \"last_run_at\" TIMESTAMPTZ", []);
    }

    /**
     * @param  list<mixed>  $params
     * @return array{rows:list<array<string,mixed>>,rowCount?:int}
     */
    private function runQuery(string $sql, array $params): array
    {
        if (is_callable($this->db)) {
            return ($this->db)($sql, $params);
        }
        $database = $this->db instanceof Database ? $this->db : new Database($this->db);

        return $database->query($sql, $params);
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function toStoredSchedule(array $row): array
    {
        return [
            'id' => isset($row['id']) && is_scalar($row['id']) ? (string) $row['id'] : '',
            'name' => isset($row['name']) && is_scalar($row['name']) ? (string) $row['name'] : '',
            'query' => self::parseJsonColumn($row['query'] ?? null, ['table' => '', 'measures' => []]),
            'format' => is_string($row['format'] ?? null) ? $row['format'] : 'csv',
            'schedule' => isset($row['schedule']) && is_scalar($row['schedule']) ? (string) $row['schedule'] : '',
            'recipients' => self::parseJsonColumn($row['recipients'] ?? null, []),
            'createdAt' => self::toIsoOrNull($row['created_at'] ?? null),
            'lastRunAt' => self::toIsoOrNull($row['last_run_at'] ?? null),
        ];
    }

    /**
     * @param  array<mixed>  $fallback
     * @return array<mixed>
     */
    private static function parseJsonColumn(mixed $value, array $fallback): array
    {
        if ($value === null) {
            return $fallback;
        }
        if (is_string($value)) {
            try {
                $decoded = json_decode($value, true, 512, JSON_THROW_ON_ERROR);

                return is_array($decoded) ? $decoded : $fallback;
            } catch (Throwable) {
                return $fallback;
            }
        }

        return is_array($value) ? $value : $fallback;
    }

    private static function toIsoOrNull(mixed $value): ?string
    {
        if ($value === null) {
            return null;
        }
        if ($value instanceof DateTimeInterface) {
            return (new DateTimeImmutable('@'.$value->getTimestamp()))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.000\Z');
        }

        return is_scalar($value) ? (string) $value : null;
    }

    /** @param list<array<string,mixed>> $rows */
    private static function formatExport(array $rows, string $format): string
    {
        return match ($format) {
            'csv' => self::toCSV($rows),
            'json' => json_encode($rows, JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR),
            'xlsx' => self::toXLSX($rows),
            default => self::toCSV($rows),
        };
    }

    /** @param list<array<string,mixed>> $rows */
    private static function toCSV(array $rows): string
    {
        if ($rows === []) {
            return '';
        }
        $headers = array_map('strval', array_keys($rows[0]));
        $lines = [implode(',', array_map(self::escapeCSVField(...), $headers))];
        foreach ($rows as $row) {
            $lines[] = implode(',', array_map(static fn (string $h): string => self::escapeCSVField($row[$h] ?? null), $headers));
        }

        return implode("\n", $lines);
    }

    private static function escapeCSVField(mixed $value): string
    {
        if ($value === null) {
            return '';
        }
        $str = is_bool($value) ? ($value ? 'true' : 'false') : (is_scalar($value) ? (string) $value : '');
        $isNumber = is_int($value) || is_float($value) || (is_string($value) && preg_match('/^-?\d+(\.\d+)?$/', $str) === 1);
        if (! $isNumber && preg_match('/^[=+\-@\t\r]/', $str) === 1) {
            $str = "'".$str;
        }
        if (str_contains($str, ',') || str_contains($str, '"') || str_contains($str, "\n") || str_contains($str, "\r")) {
            return '"'.str_replace('"', '""', $str).'"';
        }

        return $str;
    }

    /** @param list<array<string,mixed>> $rows */
    private static function toXLSX(array $rows): string
    {
        if ($rows === []) {
            return '<?xml version="1.0"?>'."\n"
                .'<?mso-application progid="Excel.Sheet"?>'."\n"
                .'<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Report"><Table></Table></Worksheet></Workbook>';
        }
        $headers = array_map('strval', array_keys($rows[0]));
        $headerRow = '<Row>'.implode('', array_map(static fn (string $h): string => '<Cell><Data ss:Type="String">'.self::escapeXml($h).'</Data></Cell>', $headers)).'</Row>';
        $dataRows = [];
        foreach ($rows as $row) {
            $cells = [];
            foreach ($headers as $h) {
                $val = $row[$h] ?? null;
                $type = (is_int($val) || is_float($val)) ? 'Number' : 'String';
                $cells[] = '<Cell><Data ss:Type="'.$type.'">'.self::escapeXml($val).'</Data></Cell>';
            }
            $dataRows[] = '<Row>'.implode('', $cells).'</Row>';
        }

        return implode("\n", array_merge([
            '<?xml version="1.0"?>',
            '<?mso-application progid="Excel.Sheet"?>',
            '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
            '<Worksheet ss:Name="Report">',
            '<Table>',
            $headerRow,
        ], $dataRows, [
            '</Table>',
            '</Worksheet>',
            '</Workbook>',
        ]));
    }

    private static function escapeXml(mixed $val): string
    {
        if ($val === null) {
            return '';
        }
        $str = is_bool($val) ? ($val ? 'true' : 'false') : (is_scalar($val) ? (string) $val : '');

        return str_replace(['&', '<', '>', '"'], ['&amp;', '&lt;', '&gt;', '&quot;'], $str);
    }

    private static function uuid4(): string
    {
        $b = random_bytes(16);
        $b[6] = chr((ord($b[6]) & 0x0F) | 0x40);
        $b[8] = chr((ord($b[8]) & 0x3F) | 0x80);

        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
    }
}
