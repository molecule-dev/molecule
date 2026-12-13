<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use InvalidArgumentException;
use Molecule\Core\DataStore;
use Ramsey\Uuid\Uuid;
use RuntimeException;
use Throwable;

final class PgliteStore implements DataStore
{
    public const string MEMORY_DATA_DIR = 'memory://';

    public const string DEFAULT_NODE_DATA_DIR = './data/pglite';

    public const string MIGRATION_LEDGER = '_molecule_migrations';

    /** @var array<string,array{support:string,note:string}> */
    public const array SQL_CAPABILITIES = [
        'fk-referential-action' => [
            'support' => 'native',
            'note' => 'PGlite is PostgreSQL compiled to WebAssembly; the bond applies the statement as written and the engine enforces the action.',
        ],
        'partial-index' => [
            'support' => 'native',
            'note' => 'PGlite is PostgreSQL and supports partial indexes; the statement is applied as written.',
        ],
        'unique-partial-index' => [
            'support' => 'native',
            'note' => 'PGlite is PostgreSQL and supports UNIQUE partial indexes; the statement is applied as written, so only rows matching the predicate are constrained.',
        ],
    ];

    /** @var list<string> */
    private const array IDEMPOTENT_PG_CODES = ['42P07', '42701', '42710', '42P06', '42P04', '42723'];

    private const string SAFE_IDENTIFIER = '/^[a-zA-Z_][a-zA-Z0-9_-]*$/D';

    private const string UUID_RE = '/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iD';

    public readonly string $dataDir;

    /** @var ?Closure(string, list<mixed>): array{rows:list<array<string,mixed>>,rowCount:?int} */
    private ?Closure $executor = null;

    private bool $ended = false;

    /** @var array<string,bool> */
    private array $hasIdColumnCache = [];

    /** @var array<string,list<string>> */
    private array $jsonColumnsCache = [];

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [])
    {
        $this->dataDir = self::chooseDataDir($config);
        if (isset($config['executor']) && is_callable($config['executor'])) {
            $this->executor = Closure::fromCallable($config['executor']);
        }
    }

    /** @param array<string,mixed> $config */
    public static function chooseDataDir(array $config = []): string
    {
        if (is_string($config['dataDir'] ?? null) && $config['dataDir'] !== '') {
            return $config['dataDir'];
        }
        $env = $_ENV['PGLITE_DATA_DIR'] ?? getenv('PGLITE_DATA_DIR');

        return is_string($env) && $env !== '' ? $env : self::DEFAULT_NODE_DATA_DIR;
    }

    /** @param Throwable|array<string,mixed>|string $err */
    public static function isIdempotencyError(Throwable|array|string $err): bool
    {
        $code = null;
        if (is_array($err)) {
            $code = is_string($err['code'] ?? null) ? $err['code'] : null;
            $msg = is_string($err['message'] ?? null) ? $err['message'] : '';
        } elseif ($err instanceof Throwable) {
            if (property_exists($err, 'sqlState') && is_string($err->sqlState)) {
                $code = $err->sqlState;
            } elseif (is_string($err->getCode()) && $err->getCode() !== '') {
                $code = $err->getCode();
            }
            $msg = $err->getMessage();
        } else {
            $msg = $err;
        }

        if ($code === '42P16') {
            return preg_match('/^multiple primary keys for table /i', $msg) === 1;
        }
        if ($code !== null && $code !== '') {
            return in_array($code, self::IDEMPOTENT_PG_CODES, true);
        }

        return preg_match('/already exists/i', $msg) === 1
            || preg_match('/duplicate (column|key|object) name/i', $msg) === 1
            || preg_match('/multiple primary keys for table/i', $msg) === 1;
    }

    /**
     * @param  list<mixed>  $values
     * @return array{rows:list<array<string,mixed>>,rowCount:?int}
     */
    public function query(string $sql, array $values = []): array
    {
        if ($this->ended) {
            throw new RuntimeException('PGlite: this pool has been ended');
        }
        if ($this->executor === null) {
            throw new RuntimeException('PGlite: no query executor configured.');
        }

        return ($this->executor)($sql, $values);
    }

    public function exec(string $sql): void
    {
        $this->query($sql);
    }

    public function connect(): self
    {
        if ($this->ended) {
            throw new RuntimeException('PGlite: this pool has been ended');
        }

        return $this;
    }

    /**
     * @template T
     *
     * @param  callable(self):T  $work
     * @return T
     */
    public function transaction(callable $work): mixed
    {
        $this->exec('BEGIN');
        try {
            $result = $work($this);
            $this->exec('COMMIT');

            return $result;
        } catch (Throwable $error) {
            try {
                $this->exec('ROLLBACK');
            } catch (Throwable) {
                // Keep original error.
            }
            throw $error;
        }
    }

    public function end(): void
    {
        $this->ended = true;
    }

    /** @return array{total:int,idle:int,waiting:int} */
    public function stats(): array
    {
        return ['total' => 1, 'idle' => 1, 'waiting' => 0];
    }

    public function findById(string $table, string|int $id): ?array
    {
        self::assertSafeIdentifier($table);
        try {
            $res = $this->query("SELECT * FROM \"{$table}\" WHERE \"id\" = \$1 LIMIT 1", [$id]);

            return $res['rows'][0] ?? null;
        } catch (Throwable $error) {
            if (self::isInvalidUuidInputError($error, $id)) {
                return null;
            }
            throw $error;
        }
    }

    public function findOne(string $table, array $where): ?array
    {
        self::assertSafeIdentifier($table);
        ['clause' => $clause, 'values' => $values] = self::buildWhere($where);
        $res = $this->query(trim("SELECT * FROM \"{$table}\" {$clause} LIMIT 1"), $values);

        return $res['rows'][0] ?? null;
    }

    public function findMany(string $table, array $options = []): array
    {
        self::assertSafeIdentifier($table);
        $where = is_array($options['where'] ?? null) ? $options['where'] : [];
        ['clause' => $clause, 'values' => $values] = self::buildWhere($where);
        if (is_array($options['select'] ?? null) && $options['select'] !== []) {
            $cols = [];
            foreach ($options['select'] as $col) {
                self::assertSafeIdentifier((string) $col);
                $cols[] = "\"{$col}\"";
            }
            $selectFields = implode(', ', $cols);
        } else {
            $selectFields = '*';
        }
        $orderBy = self::buildOrderBy(is_array($options['orderBy'] ?? null) ? $options['orderBy'] : []);
        $rawLimit = isset($options['limit']) && is_numeric($options['limit']) ? (float) $options['limit'] : 10_000.0;
        $effectiveLimit = is_finite($rawLimit) ? max(0, min((int) floor($rawLimit), 10_000)) : 10_000;
        $limit = "LIMIT {$effectiveLimit}";
        $rawOffset = isset($options['offset']) && is_numeric($options['offset']) ? (float) $options['offset'] : 0.0;
        $safeOffset = is_finite($rawOffset) ? max(0, (int) floor($rawOffset)) : 0;
        $offset = $safeOffset > 0 ? "OFFSET {$safeOffset}" : '';

        $sql = trim("SELECT {$selectFields} FROM \"{$table}\" {$clause} {$orderBy} {$limit} {$offset}");
        $res = $this->query($sql, $values);

        return $res['rows'];
    }

    public function count(string $table, array $where = []): int
    {
        self::assertSafeIdentifier($table);
        ['clause' => $clause, 'values' => $values] = self::buildWhere($where);
        $res = $this->query(trim("SELECT COUNT(*) AS \"count\" FROM \"{$table}\" {$clause}"), $values);

        return (int) ($res['rows'][0]['count'] ?? 0);
    }

    public function create(string $table, array $data): array
    {
        self::assertSafeIdentifier($table);
        if (! isset($data['id']) && $this->tableHasIdColumn($table)) {
            $data = array_merge(['id' => Uuid::uuid4()->toString()], $data);
        }
        $data = $this->serializeJsonValues($table, $data);
        $keys = array_keys($data);
        foreach ($keys as $k) {
            self::assertSafeIdentifier((string) $k);
        }
        $columns = implode(', ', array_map(static fn (string $k): string => "\"{$k}\"", $keys));
        $placeholders = implode(', ', array_map(static fn (int $i): string => '$'.($i + 1), array_keys($keys)));
        $values = array_values($data);

        $res = $this->query("INSERT INTO \"{$table}\" ({$columns}) VALUES ({$placeholders}) RETURNING *", $values);

        return ['data' => $res['rows'][0] ?? null, 'affected' => (int) ($res['rowCount'] ?? 0)];
    }

    public function updateById(string $table, string|int $id, array $data): array
    {
        self::assertSafeIdentifier($table);
        $keys = array_keys($data);
        if ($keys === []) {
            try {
                $existing = $this->query("SELECT * FROM \"{$table}\" WHERE \"id\" = \$1", [$id]);

                return ['data' => $existing['rows'][0] ?? null, 'affected' => (int) ($existing['rowCount'] ?? 0)];
            } catch (Throwable $error) {
                if (self::isInvalidUuidInputError($error, $id)) {
                    return ['data' => null, 'affected' => 0];
                }
                throw $error;
            }
        }
        foreach ($keys as $k) {
            self::assertSafeIdentifier((string) $k);
        }
        $data = $this->serializeJsonValues($table, $data);
        $setClauses = [];
        $values = [];
        foreach ($keys as $idx => $k) {
            $param = $idx + 1;
            $setClauses[] = "\"{$k}\" = \${$param}";
            $values[] = $data[$k];
        }
        $values[] = $id;
        $idParam = count($keys) + 1;

        try {
            $res = $this->query("UPDATE \"{$table}\" SET ".implode(', ', $setClauses)." WHERE \"id\" = \${$idParam} RETURNING *", $values);

            return ['data' => $res['rows'][0] ?? null, 'affected' => (int) ($res['rowCount'] ?? 0)];
        } catch (Throwable $error) {
            if (self::isInvalidUuidInputError($error, $id)) {
                return ['data' => null, 'affected' => 0];
            }
            throw $error;
        }
    }

    public function updateMany(string $table, array $where, array $data): array
    {
        if ($where === []) {
            throw new InvalidArgumentException('updateMany requires at least one WHERE condition to prevent accidental full-table updates');
        }
        self::assertSafeIdentifier($table);
        $keys = array_keys($data);
        foreach ($keys as $k) {
            self::assertSafeIdentifier((string) $k);
        }
        $data = $this->serializeJsonValues($table, $data);
        $setClauses = [];
        $setValues = [];
        foreach ($keys as $idx => $k) {
            $param = $idx + 1;
            $setClauses[] = "\"{$k}\" = \${$param}";
            $setValues[] = $data[$k];
        }
        ['clause' => $clause, 'values' => $whereValues] = self::buildWhere($where, count($keys) + 1);
        $res = $this->query("UPDATE \"{$table}\" SET ".implode(', ', $setClauses)." {$clause}", [...$setValues, ...$whereValues]);

        return ['data' => null, 'affected' => (int) ($res['rowCount'] ?? 0)];
    }

    public function deleteById(string $table, string|int $id): array
    {
        self::assertSafeIdentifier($table);
        try {
            $res = $this->query("DELETE FROM \"{$table}\" WHERE \"id\" = \$1", [$id]);

            return ['data' => null, 'affected' => (int) ($res['rowCount'] ?? 0)];
        } catch (Throwable $error) {
            if (self::isInvalidUuidInputError($error, $id)) {
                return ['data' => null, 'affected' => 0];
            }
            throw $error;
        }
    }

    public function deleteMany(string $table, array $where): array
    {
        if ($where === []) {
            throw new InvalidArgumentException('deleteMany requires at least one WHERE condition to prevent accidental full-table deletes');
        }
        self::assertSafeIdentifier($table);
        ['clause' => $clause, 'values' => $values] = self::buildWhere($where);
        $res = $this->query("DELETE FROM \"{$table}\" {$clause}", $values);

        return ['data' => null, 'affected' => (int) ($res['rowCount'] ?? 0)];
    }

    private function tableHasIdColumn(string $table): bool
    {
        if (array_key_exists($table, $this->hasIdColumnCache)) {
            return $this->hasIdColumnCache[$table];
        }
        $res = $this->query(
            "SELECT 1 FROM information_schema.columns\n       WHERE table_schema = current_schema() AND table_name = \$1 AND column_name = 'id' LIMIT 1",
            [$table],
        );
        $has = count($res['rows']) > 0;
        $this->hasIdColumnCache[$table] = $has;

        return $has;
    }

    /** @return list<string> */
    private function tableJsonColumns(string $table): array
    {
        if (array_key_exists($table, $this->jsonColumnsCache)) {
            return $this->jsonColumnsCache[$table];
        }
        $res = $this->query(
            "SELECT column_name FROM information_schema.columns\n       WHERE table_schema = current_schema() AND table_name = \$1 AND data_type IN ('json', 'jsonb')",
            [$table],
        );
        $cols = array_map(static fn (array $r): string => (string) ($r['column_name'] ?? ''), $res['rows']);
        $this->jsonColumnsCache[$table] = $cols;

        return $cols;
    }

    /**
     * @param  array<string,mixed>  $data
     * @return array<string,mixed>
     */
    private function serializeJsonValues(string $table, array $data): array
    {
        $hasComplex = false;
        foreach ($data as $v) {
            if (is_array($v) || is_object($v)) {
                $hasComplex = true;
                break;
            }
        }
        if (! $hasComplex) {
            return $data;
        }
        $jsonCols = $this->tableJsonColumns($table);
        if ($jsonCols === []) {
            return $data;
        }
        $lookup = array_fill_keys($jsonCols, true);
        foreach ($data as $k => $v) {
            if ((is_array($v) || is_object($v)) && isset($lookup[$k])) {
                $data[$k] = json_encode($v, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
            }
        }

        return $data;
    }

    private static function isInvalidUuidInputError(Throwable $error, string|int $id): bool
    {
        $code = property_exists($error, 'sqlState') && is_string($error->sqlState)
            ? $error->sqlState
            : (is_string($error->getCode()) ? $error->getCode() : '');

        return $code === '22P02'
            && preg_match('/invalid input syntax for type uuid/i', $error->getMessage()) === 1
            && preg_match(self::UUID_RE, (string) $id) !== 1;
    }

    private static function assertSafeIdentifier(string $name): void
    {
        if (preg_match(self::SAFE_IDENTIFIER, $name) !== 1) {
            throw new InvalidArgumentException("Invalid SQL identifier: {$name}");
        }
    }

    /**
     * @param  array<mixed>  $conditions
     * @return array{clause:string,values:list<mixed>}
     */
    private static function buildWhere(array $conditions, int $startIndex = 1): array
    {
        if ($conditions === []) {
            return ['clause' => '', 'values' => []];
        }
        $parts = [];
        $values = [];
        $paramIdx = $startIndex;
        foreach ($conditions as $cond) {
            if (! is_array($cond)) {
                throw new InvalidArgumentException('Invalid WHERE condition.');
            }
            $field = (string) ($cond['field'] ?? '');
            self::assertSafeIdentifier($field);
            $op = (string) ($cond['operator'] ?? '');
            $val = $cond['value'] ?? null;
            switch ($op) {
                case '=':
                case '!=':
                case '>':
                case '<':
                case '>=':
                case '<=':
                    if (is_array($val)) {
                        throw new InvalidArgumentException("'{$op}' operator takes one value, not a list (field \"{$field}\"); use 'in' for a list");
                    }
                    $parts[] = "\"{$field}\" {$op} \${$paramIdx}";
                    $values[] = $val;
                    $paramIdx++;
                    break;
                case 'in':
                case 'not_in':
                    if (! is_array($val) || ! array_is_list($val)) {
                        throw new InvalidArgumentException("'{$op}' operator requires an array value (field \"{$field}\")");
                    }
                    $expr = $op === 'in' ? "= ANY(\${$paramIdx})" : "!= ALL(\${$paramIdx})";
                    $parts[] = "\"{$field}\" {$expr}";
                    $values[] = $val;
                    $paramIdx++;
                    break;
                case 'like':
                    $parts[] = "\"{$field}\" ILIKE \${$paramIdx} ESCAPE '\\'";
                    $values[] = $val;
                    $paramIdx++;
                    break;
                case 'ilike':
                    $parts[] = "\"{$field}\" ILIKE \${$paramIdx} ESCAPE '\\'";
                    $values[] = '%'.addcslashes((string) $val, '%_\\').'%';
                    $paramIdx++;
                    break;
                case 'is_null':
                    $parts[] = "\"{$field}\" IS NULL";
                    break;
                case 'is_not_null':
                    $parts[] = "\"{$field}\" IS NOT NULL";
                    break;
                default:
                    throw new InvalidArgumentException("Invalid SQL operator: {$op}. The operators are lowercase: =, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null.");
            }
        }

        return ['clause' => 'WHERE '.implode(' AND ', $parts), 'values' => $values];
    }

    /** @param array<mixed> $orderBy */
    private static function buildOrderBy(array $orderBy): string
    {
        if ($orderBy === []) {
            return '';
        }
        $items = [];
        foreach ($orderBy as $o) {
            if (! is_array($o)) {
                continue;
            }
            $field = (string) ($o['field'] ?? '');
            self::assertSafeIdentifier($field);
            $dir = strtolower((string) ($o['direction'] ?? 'asc')) === 'desc' ? 'DESC' : 'ASC';
            $items[] = "\"{$field}\" {$dir}";
        }

        return $items !== [] ? 'ORDER BY '.implode(', ', $items) : '';
    }
}
