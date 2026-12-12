<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Illuminate\Support\Str;
use Molecule\Core\AuditExport;
use Molecule\Core\DataStore;

final readonly class DatabaseAudit
{
    public function __construct(private DataStore $store, private string $table = 'audit_log') {}

    private static function timestamp(DateTimeInterface|string $value): string
    {
        $date = is_string($value) ? new DateTimeImmutable($value) : DateTimeImmutable::createFromInterface($value);

        return $date->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }

    /** @param array<string,mixed> $entry */
    public function log(array $entry): void
    {
        $this->store->create($this->table, ['id' => (string) Str::uuid(), 'actor' => $entry['actor'], 'action' => $entry['action'], 'resource' => $entry['resource'], 'resource_id' => $entry['resourceId'] ?? null, 'details' => isset($entry['details']) ? json_encode($entry['details'], AuditExport::JSON) : null, 'ip' => $entry['ip'] ?? null, 'user_agent' => $entry['userAgent'] ?? null, 'timestamp' => self::timestamp('now')]);
    }

    /** @param array<string,mixed> $query
     * @return list<array<string,mixed>> */
    private static function conditions(array $query): array
    {
        $where = [];
        foreach (['actor', 'action', 'resource', 'resourceId'] as $key) {
            if (isset($query[$key]) && $query[$key] !== '') {
                $where[] = ['field' => $key === 'resourceId' ? 'resource_id' : $key, 'operator' => '=', 'value' => $query[$key]];
            }
        }
        foreach (['startDate' => '>=', 'endDate' => '<='] as $key => $op) {
            if (isset($query[$key])) {
                $where[] = ['field' => 'timestamp', 'operator' => $op, 'value' => self::timestamp($query[$key])];
            }
        }

        return $where;
    }

    /** @param list<array<string,mixed>> $where
     * @param array<string,int> $page
     * @return list<array<string,mixed>> */
    private function records(array $where, array $page = []): array
    {
        $orderBy = [['field' => 'timestamp', 'direction' => 'desc'], ['field' => 'id', 'direction' => 'desc']];
        $records = [];
        foreach ($this->store->findMany($this->table, compact('where', 'orderBy') + $page) as $row) {
            $record = ['id' => $row['id'], 'actor' => $row['actor'], 'action' => $row['action'], 'resource' => $row['resource'], 'timestamp' => self::timestamp($row['timestamp'])];
            foreach (['resource_id' => 'resourceId', 'details' => 'details', 'ip' => 'ip', 'user_agent' => 'userAgent'] as $key => $name) {
                if (isset($row[$key])) {
                    $record[$name] = $key === 'details' ? json_decode($row[$key], true, flags: JSON_THROW_ON_ERROR) : $row[$key];
                }
            }
            $records[] = $record;
        }

        return $records;
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function query(array $options = []): array
    {
        $where = self::conditions($options);
        $page = $options['page'] ?? 1;
        $perPage = $options['perPage'] ?? 20;
        $data = $this->records($where, ['limit' => $perPage, 'offset' => ($page - 1) * $perPage]);
        $total = $this->store->count($this->table, $where);

        return compact('data', 'total', 'page', 'perPage') + ['totalPages' => (int) ceil($total / $perPage)];
    }

    /** @param array<string,mixed> $options */
    public function export(array $options, string $format): string
    {
        return AuditExport::encode($this->records(self::conditions($options)), $format);
    }
}
