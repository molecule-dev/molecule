<?php

declare(strict_types=1);

namespace Molecule\Core;

use Illuminate\Database\Connection;
use Illuminate\Database\Query\Builder;
use InvalidArgumentException;
use Ramsey\Uuid\Uuid;

abstract class SqlStore implements DataStore
{
    abstract protected string $driver {get; }

    abstract protected function like(Builder $query, string $column, string $pattern): void;

    public function __construct(protected readonly Connection $db)
    {
        if ($db->getDriverName() !== $this->driver) {
            throw new InvalidArgumentException('Incorrect database driver for store.');
        }
    }

    private static function identifier(mixed $name): string
    {
        if (! is_string($name) || ! preg_match('/^[a-zA-Z_][a-zA-Z0-9_-]*$/D', $name)) {
            throw new InvalidArgumentException('Invalid SQL identifier: '.(is_scalar($name) ? $name : get_debug_type($name)));
        }

        return $name;
    }

    /** @param array<mixed> $where */
    private function query(string $table, array $where, string $caller): Builder
    {
        $q = $this->db->table(self::identifier($table));
        $label = $caller === 'findMany' ? 'findMany(table, options).where' : $caller.'(table, where)';
        if (! array_is_list($where)) {
            $hint = array_key_exists('where', $where) ? ' The object has a `where` key — that is the findMany options shape. findMany takes { where: [...] }; findOne, count, updateMany and deleteMany take the condition array itself.' : " It looks like a single condition or a key map. Pass an ARRAY of conditions, e.g. [{ field: 'status', operator: '=', value: 'active' }].";
            throw new InvalidArgumentException($label.' must be an ARRAY of { field, operator, value } conditions, not an object.'.$hint);
        }
        foreach ($where as $i => $c) {
            if (! is_array($c)) {
                throw new InvalidArgumentException($label."[$i] must be an object like { field, operator, value }; got ".self::shape($c).'.');
            }
            if (! is_string($c['field'] ?? null) || $c['field'] === '') {
                throw new InvalidArgumentException($label."[$i].field must be a non-empty column name string; got ".(array_key_exists('field', $c) ? self::shape($c['field']) : 'a undefined').'.');
            }
            $field = self::identifier($c['field']);
            $op = $c['operator'] ?? '';
            $value = $c['value'] ?? null;
            $ops = '=, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null';
            if (! is_string($op) || $op === '') {
                throw new InvalidArgumentException($label."[$i].operator must be one of: $ops; got ".(array_key_exists('operator', $c) ? self::shape($c['operator']) : 'a undefined').'.');
            }
            if (in_array($op, ['=', '!=', '>', '<', '>=', '<='], true)) {
                if (is_array($value)) {
                    throw new InvalidArgumentException("'$op' operator takes one value, not a list (field \"$field\"); use 'in' for a list");
                }
                if ($value === null) {
                    $q->whereRaw('1 = 0');
                } else {
                    $q->where($field, $op, $value);
                }
            } elseif ($op === 'in' || $op === 'not_in') {
                if (! is_array($value) || ! array_is_list($value)) {
                    throw new InvalidArgumentException("'$op' operator requires an array value (field \"$field\")");
                }
                $q->whereIn($field, $value, 'and', $op === 'not_in');
            } elseif ($op === 'like' || $op === 'ilike') {
                $pattern = $op === 'like' ? (string) $value : '%'.addcslashes((string) $value, '%_\\').'%';
                $this->like($q, $field, $pattern);
            } elseif ($op === 'is_null' || $op === 'is_not_null') {
                $q->whereNull($field, 'and', $op === 'is_not_null');
            } else {
                throw new InvalidArgumentException("Invalid SQL operator: $op. The operators are lowercase: $ops.");
            }
        }

        return $q;
    }

    private static function shape(mixed $v): string
    {
        return match (true) {
            $v === null => 'null',is_array($v) => array_is_list($v) ? 'an array' : 'a object',is_string($v) => 'a string',is_bool($v) => 'a boolean',is_int($v) || is_float($v) => 'a number',default => 'a non-plain object'
        };
    }

    public function findById(string $table, string|int $id): ?array
    {
        return $this->findOne($table, [['field' => 'id', 'operator' => '=', 'value' => $id]]);
    }

    public function findOne(string $table, array $where): ?array
    {
        $row = $this->query($table, $where, 'findOne')->first();

        return $row === null ? null : (array) $row;
    }

    public function findMany(string $table, array $options = []): array
    {
        $label = 'findMany(table, options)';
        if ($options && array_is_list($options)) {
            throw new InvalidArgumentException($label.': the second argument must be an options OBJECT like { where: [{ field, operator, value }] }, not a bare condition array. findOne and count take the condition array itself; findMany wraps it in `where` — did you mean { where: [...] }?');
        }
        $unknown = array_diff(array_keys($options), ['where', 'orderBy', 'select', 'limit', 'offset']);
        if ($unknown) {
            $hint = match (true) {
                (bool) array_intersect($unknown, ['field', 'operator', 'value']) => ' The object looks like a single condition: conditions go in an ARRAY under `where`, e.g. { where: [{ field, operator, value }] }.',
                (bool) array_intersect($unknown, ['conditions', 'filter', 'filters']) => ' Filters belong under `where`: { where: [{ field, operator, value }] }.',
                default => ' A filter is silently ignored unless it is under `where`; the options are where, orderBy, limit, offset and select.'
            };
            throw new InvalidArgumentException($label.': unknown option(s) "'.implode('", "', $unknown).'".'.$hint);
        }
        foreach (['where' => '{ field, operator, value } conditions', 'orderBy' => '{ field, direction } objects', 'select' => 'column names'] as $name => $example) {
            if (array_key_exists($name, $options) && ! is_array($options[$name])) {
                throw new InvalidArgumentException("$label.$name must be an ARRAY of $example; got ".self::shape($options[$name]).'.');
            }
        }
        $q = $this->query($table, $options['where'] ?? [], 'findMany');
        foreach ($options['orderBy'] ?? [] as $i => $order) {
            if (! is_string($order['field'] ?? null) || $order['field'] === '') {
                throw new InvalidArgumentException("$label.orderBy[$i] must be an object like { field: 'createdAt', direction: 'desc' }.");
            }
            $q->orderBy(self::identifier($order['field']), strtolower($order['direction'] ?? 'asc') === 'desc' ? 'desc' : 'asc');
        }
        if (isset($options['select'])) {
            $cols = [];
            foreach ($options['select'] as $i => $col) {
                if (! is_string($col) || $col === '') {
                    throw new InvalidArgumentException("$label.select[$i] must be a non-empty column name string; got ".self::shape($col).'.');
                }
                $cols[] = self::identifier($col);
            }
            $q->select($cols);
        }
        $q->limit(max(0, min(10000, (int) ($options['limit'] ?? 10000))))->offset(max(0, (int) ($options['offset'] ?? 0)));
        $rows = [];
        foreach ($q->get() as $row) {
            $rows[] = (array) $row;
        }

        return $rows;
    }

    public function count(string $table, array $where = []): int
    {
        return $this->query($table, $where, 'count')->count();
    }

    /** @param array<string,mixed> $data
     * @return array<string,mixed> */
    private static function values(array $data): array
    {
        foreach ($data as $key => $v) {
            self::identifier($key);
            if (is_array($v) || $v instanceof \stdClass) {
                $data[$key] = json_encode($v, JSON_THROW_ON_ERROR);
            }
        }

        return $data;
    }

    public function create(string $table, array $data): array
    {
        $q = $this->query($table, [], 'create');
        if (! isset($data['id']) && $this->db->getSchemaBuilder()->hasColumn($table, 'id')) {
            $data['id'] = Uuid::uuid4()->toString();
        }
        if (! $data) {
            throw new InvalidArgumentException('Missing fields for insert.');
        }

        return $this->db->transaction(function () use ($q, $data, $table) {
            $q->insert(self::values($data));

            return ['data' => isset($data['id']) ? $this->findById($table, $data['id']) : $data, 'affected' => 1];
        });
    }

    public function updateById(string $table, string|int $id, array $data): array
    {
        return $this->db->transaction(function () use ($table, $id, $data) {
            $q = $this->query($table, [], 'updateById')->where('id', '=', $id);
            if ($q->lockForUpdate()->first() === null) {
                return ['data' => null, 'affected' => 0];
            }
            if ($data) {
                $q->update(self::values($data));
            }

            return ['data' => $this->findById($table, $data['id'] ?? $id), 'affected' => 1];
        });
    }

    public function updateMany(string $table, array $where, array $data): array
    {
        if (! $where) {
            throw new InvalidArgumentException('updateMany requires at least one WHERE condition to prevent accidental full-table updates');
        }

        return ['data' => null, 'affected' => $this->query($table, $where, 'updateMany')->update(self::values($data))];
    }

    public function deleteById(string $table, string|int $id): array
    {
        return $this->deleteMany($table, [['field' => 'id', 'operator' => '=', 'value' => $id]]);
    }

    public function deleteMany(string $table, array $where): array
    {
        if (! $where) {
            throw new InvalidArgumentException('deleteMany requires at least one WHERE condition to prevent accidental full-table deletes');
        }

        return ['data' => null, 'affected' => $this->query($table, $where, 'deleteMany')->delete()];
    }
}
