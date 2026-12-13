<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use InvalidArgumentException;
use Molecule\Core\DataStore;
use Ramsey\Uuid\Uuid;
use RuntimeException;
use Symfony\Component\Process\Process;
use Throwable;

final class DuckdbStore implements DataStore
{
    public const string MEMORY_PATH = ':memory:';

    public const string DEFAULT_DUCKDB_PATH = './data/app.duckdb';

    public const string DEFAULT_MEMORY_LIMIT = '1GB';

    public const int DEFAULT_THREADS = 4;

    public const string MIGRATION_LEDGER = '_molecule_migrations';

    /** @var array<string,array{support:string,note:string}> */
    public const array SQL_CAPABILITIES = [
        'fk-referential-action' => [
            'support' => 'unsupported',
            'note' => 'DuckDB rejects ON DELETE and ON UPDATE CASCADE, SET NULL and SET DEFAULT at parse time and has no triggers, so a cascading or nulling delete cannot be reproduced. Select a database provider that enforces referential actions, or remove the resource whose schema needs them.',
        ],
        'partial-index' => [
            'support' => 'translated',
            'note' => 'Applied as a full index on the same columns. The WHERE clause only narrows which rows the index covers, so query results are identical without it.',
        ],
        'unique-partial-index' => [
            'support' => 'translated',
            'note' => 'Applied as a UNIQUE index over CASE WHEN <predicate> THEN <column> END for each indexed column. Rows outside the predicate get NULL keys, which DuckDB keeps distinct, so exactly the rows PostgreSQL would constrain are constrained.',
        ],
    ];

    private const string SAFE_IDENTIFIER = '/^[a-zA-Z_][a-zA-Z0-9_-]*$/D';

    private const string CREATE_INDEX_HEAD = '/^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(?:[^"]|"")*"|[A-Za-z_][\w$-]*)\s+ON\s+(?:"(?:[^"]|"")*"|[A-Za-z_][\w$.-]*)\s*/i';

    private const string USING_METHOD = '/^USING\s+([A-Za-z_][A-Za-z0-9_]*)\s*/i';

    private const int STATEMENT_IN_MESSAGE_CAP = 200;

    private string $driverName;

    /** @var array<string,mixed> */
    private array $config;

    /** @var ?Closure(string, list<mixed>): array{rows:list<array<string,mixed>>,rowCount:?int} */
    private ?Closure $executor = null;

    private bool $ended = false;

    /** @var array<string,list<string>> */
    private array $jsonColumnsCache = [];

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], string $driverName = 'DuckDB')
    {
        $this->config = $config;
        $this->driverName = $driverName;
        if (isset($config['executor']) && is_callable($config['executor'])) {
            $this->executor = Closure::fromCallable($config['executor']);
        }
    }

    /** @return list<array{text:string,start:int,end:int}> */
    public static function splitSqlStatements(string $sql): array
    {
        $statements = [];
        $masked = self::maskSql($sql);
        $start = 0;
        $len = strlen($sql);
        while (($pos = strpos($masked, ';', $start)) !== false) {
            $end = $pos + 1;
            $statements[] = ['text' => substr($sql, $start, $end - $start), 'start' => $start, 'end' => $end];
            $start = $end;
        }
        if ($start < $len) {
            $statements[] = ['text' => substr($sql, $start), 'start' => $start, 'end' => $len];
        }

        return $statements;
    }

    public static function maskSql(string $text): string
    {
        $masked = '';
        $len = strlen($text);
        $index = 0;
        while ($index < $len) {
            $start = $index;
            $char = $text[$index++];
            if ($char === '-' && ($text[$index] ?? '') === '-') {
                while ($index < $len && $text[$index] !== "\n" && $text[$index] !== "\r") {
                    $index++;
                }
            } elseif ($char === '/' && ($text[$index] ?? '') === '*') {
                $index++;
                $depth = 1;
                while ($depth > 0 && $index < $len) {
                    if (substr($text, $index, 2) === '/*') {
                        $depth++;
                        $index += 2;
                    } elseif (substr($text, $index, 2) === '*/') {
                        $depth--;
                        $index += 2;
                    } else {
                        $index++;
                    }
                }
            } elseif ($char === "'" || $char === '"') {
                $prev = $start > 0 ? $text[$start - 1] : '';
                $prev2 = $start > 1 ? $text[$start - 2] : '';
                $escaped = $char === "'" && ($prev === 'e' || $prev === 'E') && preg_match('/[\w$]/', $prev2) !== 1;
                while ($index < $len) {
                    $next = $text[$index++];
                    if ($escaped && $next === '\\') {
                        $index = min($index + 1, $len);
                    } elseif ($next === $char) {
                        if (($text[$index] ?? '') === $char) {
                            $index++;
                        } else {
                            break;
                        }
                    }
                }
                if ($char === '"') {
                    $masked .= '"'.str_repeat(' ', max(0, $index - $start - 2)).($index - $start > 1 ? '"' : '');

                    continue;
                }
            } elseif ($char === '$' && preg_match('/[\w$]/', $start > 0 ? $text[$start - 1] : '') !== 1) {
                if (preg_match('/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/', substr($text, $start), $opener) === 1) {
                    $tag = $opener[0];
                    $close = strpos($text, $tag, $start + strlen($tag));
                    $index = $close === false ? $len : $close + strlen($tag);
                } else {
                    $masked .= $char;

                    continue;
                }
            } else {
                $masked .= $char;

                continue;
            }
            $masked .= str_repeat(' ', $index - $start);
        }

        return $masked;
    }

    /** @return list<string> */
    public static function splitSqlColumns(string $columns): array
    {
        $masked = self::maskSql($columns);
        $parts = [];
        $depth = 0;
        $start = 0;
        $len = strlen($masked);
        for ($i = 0; $i < $len; $i++) {
            $ch = $masked[$i];
            if ($ch === '(') {
                $depth++;
            } elseif ($ch === ')') {
                $depth--;
            } elseif ($ch === ',' && $depth === 0) {
                $piece = trim(substr($columns, $start, $i - $start));
                if ($piece !== '') {
                    $parts[] = $piece;
                }
                $start = $i + 1;
            }
        }
        $tail = trim(substr($columns, $start));
        if ($tail !== '') {
            $parts[] = $tail;
        }

        return $parts;
    }

    /** @return array{unique:bool,prefix:string,columns:string,afterClose:string,predicate:?string,afterPredicate:?string,optionsBeforeWhere:string}|null */
    public static function parseCreateIndexStatement(string $statement): ?array
    {
        $masked = self::maskSql($statement);
        if (preg_match(self::CREATE_INDEX_HEAD, $masked, $head) !== 1) {
            return null;
        }
        $headLen = strlen($head[0]);
        $cursor = $headLen;
        $hasUsing = preg_match(self::USING_METHOD, substr($masked, $cursor), $using) === 1;
        if ($hasUsing) {
            $cursor += strlen($using[0]);
        }
        if (($masked[$cursor] ?? '') !== '(') {
            return null;
        }
        $closeAt = self::matchingParen($masked, $cursor);
        if ($closeAt < 0) {
            return null;
        }

        $beforeParen = $hasUsing ? substr($statement, 0, $headLen) : substr($statement, 0, $cursor);
        $prefix = $beforeParen.'(';
        $columns = substr($statement, $cursor + 1, $closeAt - ($cursor + 1));
        $afterClose = substr($statement, $closeAt + 1);
        $maskedAfterClose = substr($masked, $closeAt + 1);
        $unique = isset($head[1]);

        if (preg_match('/\bWHERE\b/i', $maskedAfterClose, $whereMatch, PREG_OFFSET_CAPTURE) !== 1) {
            return [
                'unique' => $unique,
                'prefix' => $prefix,
                'columns' => $columns,
                'afterClose' => $afterClose,
                'predicate' => null,
                'afterPredicate' => null,
                'optionsBeforeWhere' => '',
            ];
        }

        $whereOffset = $whereMatch[0][1];
        $whereLen = strlen($whereMatch[0][0]);
        $predicateStart = $closeAt + 1 + $whereOffset + $whereLen;
        if (preg_match('/;\s*$/', $statement, $semiMatch, PREG_OFFSET_CAPTURE) === 1) {
            $predicateEnd = $semiMatch[0][1];
        } else {
            $predicateEnd = strlen($statement);
        }

        return [
            'unique' => $unique,
            'prefix' => $prefix,
            'columns' => $columns,
            'afterClose' => $afterClose,
            'predicate' => trim(substr($statement, $predicateStart, $predicateEnd - $predicateStart)),
            'afterPredicate' => substr($statement, $predicateEnd),
            'optionsBeforeWhere' => trim(substr($statement, $closeAt + 1, ($predicateStart - $whereLen) - ($closeAt + 1))),
        ];
    }

    /** @return list<string> */
    public static function referentialActionsIn(string $statement): array
    {
        $masked = self::maskSql($statement);
        $actions = [];
        preg_match_all('/\bON\s+(DELETE|UPDATE)\s+(CASCADE|SET\s+NULL|SET\s+DEFAULT)\b/i', $masked, $matches, PREG_SET_ORDER);
        foreach ($matches as $m) {
            $event = strtoupper($m[1]);
            $what = strtoupper((string) preg_replace('/\s+/', ' ', $m[2]));
            $actions[] = "ON {$event} {$what}";
        }

        return $actions;
    }

    /** @param array{source?:string} $options */
    public static function translateDdlToDuckdb(string $sql, array $options = []): string
    {
        $source = $options['source'] ?? null;
        $cap = self::SQL_CAPABILITIES['fk-referential-action'];
        foreach (self::splitSqlStatements($sql) as $stmt) {
            $actions = self::referentialActionsIn($stmt['text']);
            if ($actions !== []) {
                $detail = $actions[0];
                $srcSuffix = $source !== null && $source !== '' ? " in {$source}" : '';
                throw new UnsupportedSqlFeatureError([
                    'feature' => 'fk-referential-action',
                    'detail' => $detail,
                    'source' => $source,
                    'message' => "DuckDB cannot apply {$detail}{$srcSuffix} \u{2014} {$cap['note']}",
                ]);
            }
        }

        $chunks = [];
        $cursor = 0;
        foreach (self::splitSqlStatements($sql) as $stmt) {
            $chunks[] = substr($sql, $cursor, $stmt['start'] - $cursor);
            $chunks[] = self::rewriteIndexStatement($stmt['text']);
            $cursor = $stmt['end'];
        }
        $chunks[] = substr($sql, $cursor);
        $ddl = implode('', $chunks);

        $masked = self::maskSql($ddl);
        $rewritten = [];
        $start = 0;
        preg_match_all('/(?<![\w$])jsonb(?![\w$])/i', $masked, $matches, PREG_OFFSET_CAPTURE);
        foreach ($matches[0] as $match) {
            $offset = $match[1];
            $rewritten[] = substr($ddl, $start, $offset - $start);
            $rewritten[] = 'json';
            $start = $offset + strlen($match[0]);
        }

        return implode('', $rewritten).substr($ddl, $start);
    }

    public static function coerceDuckdbParam(mixed $value): mixed
    {
        if ($value === null || is_bool($value) || is_int($value) || is_float($value) || is_string($value)) {
            return $value;
        }
        if ($value instanceof DateTimeInterface) {
            return DateTimeImmutable::createFromInterface($value)->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
        }
        if (is_array($value) || is_object($value)) {
            return json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
        }
        throw new InvalidArgumentException(
            'DuckDB: cannot bind a value of type '.gettype($value)." \u{2014} pass a string, number, boolean, bigint, Date, Uint8Array, plain object or array.",
        );
    }

    /**
     * @param  list<array<string,mixed>>  $rows
     * @param  list<string>  $jsonColumns
     * @return list<array<string,mixed>>
     */
    public static function parseJsonColumns(array $rows, array $jsonColumns): array
    {
        if ($jsonColumns === []) {
            return $rows;
        }
        $lookup = array_fill_keys(array_map('strtolower', $jsonColumns), true);
        foreach ($rows as $i => $row) {
            foreach ($row as $key => $val) {
                if (isset($lookup[strtolower((string) $key)]) && is_string($val)) {
                    try {
                        $rows[$i][$key] = json_decode($val, true, 512, JSON_THROW_ON_ERROR);
                    } catch (\JsonException) {
                        // Leave raw non-JSON string untouched.
                    }
                }
            }
        }

        return $rows;
    }

    public static function isIdempotencyError(Throwable|string $err): bool
    {
        $msg = $err instanceof Throwable ? $err->getMessage() : $err;

        return preg_match('/^Catalog Error: [A-Za-z ]+ with name "[^\n]+" already exists!(?:$| \x{2014} in: |\r?\n)/iu', $msg) === 1;
    }

    /**
     * @param  list<mixed>  $values
     * @return array{rows:list<array<string,mixed>>,rowCount:?int}
     */
    public function query(string $sql, array $values = []): array
    {
        if ($this->ended) {
            throw new RuntimeException("{$this->driverName}: this pool has been ended");
        }
        $coerced = array_map(self::coerceDuckdbParam(...), $values);
        try {
            if ($this->executor !== null) {
                return ($this->executor)($sql, $coerced);
            }
            $bin = is_string($this->config['duckdbBin'] ?? null) && $this->config['duckdbBin'] !== ''
                ? $this->config['duckdbBin']
                : 'duckdb';
            $path = is_string($this->config['path'] ?? null) && $this->config['path'] !== ''
                ? $this->config['path']
                : self::MEMORY_PATH;
            $args = [$bin, '-json', $path, $sql];
            $proc = new Process($args, null, null, null, 30.0);
            if ($proc->run() !== 0) {
                throw new RuntimeException(trim($proc->getErrorOutput()) ?: 'DuckDB CLI failed');
            }
            $out = trim($proc->getOutput());
            if ($out === '') {
                return ['rows' => [], 'rowCount' => 0];
            }
            $decoded = json_decode($out, true, 512, JSON_THROW_ON_ERROR);
            /** @var list<array<string,mixed>> $rows */
            $rows = is_array($decoded) && array_is_list($decoded) ? $decoded : [];

            return ['rows' => $rows, 'rowCount' => count($rows)];
        } catch (Throwable $error) {
            $oneLine = substr(trim((string) preg_replace('/\s+/', ' ', $sql)), 0, self::STATEMENT_IN_MESSAGE_CAP);
            $msg = $error->getMessage();
            if (! str_contains($msg, " \u{2014} in: ")) {
                throw new RuntimeException("{$msg} \u{2014} in: {$oneLine}", (int) $error->getCode(), $error);
            }
            throw $error;
        }
    }

    public function connect(): self
    {
        if ($this->ended) {
            throw new RuntimeException("{$this->driverName}: this pool has been ended");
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
        $this->query('BEGIN');
        try {
            $result = $work($this);
            $this->query('COMMIT');

            return $result;
        } catch (Throwable $error) {
            try {
                $this->query('ROLLBACK');
            } catch (Throwable) {
                // Keep original failure.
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
        $res = $this->queryOn($table, "SELECT * FROM \"{$table}\" WHERE \"id\" = ? LIMIT 1", [$id]);

        return $res['rows'][0] ?? null;
    }

    public function findOne(string $table, array $where): ?array
    {
        self::assertSafeIdentifier($table);
        ['clause' => $clause, 'values' => $values] = self::buildWhere($where);
        $res = $this->queryOn($table, trim("SELECT * FROM \"{$table}\" {$clause} LIMIT 1"), $values);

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
        $effectiveLimit = max(0, min((int) ($options['limit'] ?? 10_000), 10_000));
        $limit = "LIMIT {$effectiveLimit}";
        $safeOffset = isset($options['offset']) ? max(0, (int) floor((float) $options['offset'])) : 0;
        $offset = $safeOffset > 0 ? "OFFSET {$safeOffset}" : '';

        $sql = trim("SELECT {$selectFields} FROM \"{$table}\" {$clause} {$orderBy} {$limit} {$offset}");
        $res = $this->queryOn($table, $sql, $values);

        return $res['rows'];
    }

    public function count(string $table, array $where = []): int
    {
        self::assertSafeIdentifier($table);
        ['clause' => $clause, 'values' => $values] = self::buildWhere($where);
        $res = $this->queryOn($table, "SELECT COUNT(*) AS \"count\" FROM \"{$table}\" {$clause}", $values);

        return (int) ($res['rows'][0]['count'] ?? 0);
    }

    public function create(string $table, array $data): array
    {
        self::assertSafeIdentifier($table);
        if (! isset($data['id'])) {
            $data = array_merge(['id' => Uuid::uuid4()->toString()], $data);
        }
        $keys = array_keys($data);
        foreach ($keys as $k) {
            self::assertSafeIdentifier((string) $k);
        }
        $columns = implode(', ', array_map(static fn (string $k): string => "\"{$k}\"", $keys));
        $placeholders = implode(', ', array_fill(0, count($keys), '?'));
        $values = array_values($data);

        $res = $this->queryOn($table, "INSERT INTO \"{$table}\" ({$columns}) VALUES ({$placeholders}) RETURNING *", $values);

        return ['data' => $res['rows'][0] ?? null, 'affected' => (int) ($res['rowCount'] ?? 0)];
    }

    public function updateById(string $table, string|int $id, array $data): array
    {
        self::assertSafeIdentifier($table);
        $keys = array_keys($data);
        if ($keys === []) {
            $existing = $this->queryOn($table, "SELECT * FROM \"{$table}\" WHERE \"id\" = ? LIMIT 1", [$id]);

            return ['data' => $existing['rows'][0] ?? null, 'affected' => count($existing['rows'])];
        }
        foreach ($keys as $k) {
            self::assertSafeIdentifier((string) $k);
        }
        $setClauses = implode(', ', array_map(static fn (string $k): string => "\"{$k}\" = ?", $keys));
        $values = [...array_values($data), $id];

        $res = $this->queryOn($table, "UPDATE \"{$table}\" SET {$setClauses} WHERE \"id\" = ? RETURNING *", $values);

        return ['data' => $res['rows'][0] ?? null, 'affected' => (int) ($res['rowCount'] ?? 0)];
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
        $setClauses = implode(', ', array_map(static fn (string $k): string => "\"{$k}\" = ?", $keys));
        ['clause' => $clause, 'values' => $whereValues] = self::buildWhere($where);
        $values = [...array_values($data), ...$whereValues];

        $res = $this->queryOn($table, "UPDATE \"{$table}\" SET {$setClauses} {$clause}", $values);

        return ['data' => null, 'affected' => (int) ($res['rowCount'] ?? 0)];
    }

    public function deleteById(string $table, string|int $id): array
    {
        self::assertSafeIdentifier($table);
        $res = $this->queryOn($table, "DELETE FROM \"{$table}\" WHERE \"id\" = ?", [$id]);

        return ['data' => null, 'affected' => (int) ($res['rowCount'] ?? 0)];
    }

    public function deleteMany(string $table, array $where): array
    {
        if ($where === []) {
            throw new InvalidArgumentException('deleteMany requires at least one WHERE condition to prevent accidental full-table deletes');
        }
        self::assertSafeIdentifier($table);
        ['clause' => $clause, 'values' => $values] = self::buildWhere($where);
        $res = $this->queryOn($table, "DELETE FROM \"{$table}\" {$clause}", $values);

        return ['data' => null, 'affected' => (int) ($res['rowCount'] ?? 0)];
    }

    /** @return list<string> */
    private function jsonColumnsFor(string $table): array
    {
        if (array_key_exists($table, $this->jsonColumnsCache)) {
            return $this->jsonColumnsCache[$table];
        }
        try {
            $res = $this->query(
                "SELECT column_name FROM information_schema.columns WHERE table_name = ? AND data_type = 'JSON'",
                [$table],
            );
            $cols = array_map(
                static fn (array $r): string => strtolower((string) ($r['column_name'] ?? '')),
                $res['rows'],
            );
            $this->jsonColumnsCache[$table] = $cols;

            return $cols;
        } catch (Throwable) {
            return [];
        }
    }

    /**
     * @param  list<mixed>  $values
     * @return array{rows:list<array<string,mixed>>,rowCount:?int}
     */
    private function queryOn(string $table, string $sql, array $values = []): array
    {
        try {
            $res = $this->query($sql, $values);
        } catch (Throwable $error) {
            $msg = $error->getMessage();
            if (
                preg_match('/does not exist|referenced table .* not found|no matching entry/i', $msg) === 1
                && ! str_contains($msg, "(table \"{$table}\")")
            ) {
                throw new RuntimeException("{$msg} (table \"{$table}\")", (int) $error->getCode(), $error);
            }
            throw $error;
        }

        return [
            'rows' => self::parseJsonColumns($res['rows'], $this->jsonColumnsFor($table)),
            'rowCount' => $res['rowCount'],
        ];
    }

    private static function rewriteIndexStatement(string $statement): string
    {
        $index = self::parseCreateIndexStatement($statement);
        if ($index === null) {
            return $statement;
        }
        if ($index['optionsBeforeWhere'] !== '') {
            throw new RuntimeException(
                "DuckDB: index options are not supported (\"{$index['optionsBeforeWhere']}\") \u{2014} remove them from the index or use a database that supports them.",
            );
        }
        if ($index['predicate'] === null) {
            return $index['prefix'].$index['columns'].')'.$index['afterClose'];
        }
        if (! $index['unique']) {
            return $index['prefix'].$index['columns'].')'.($index['afterPredicate'] ?? '');
        }
        $predicate = $index['predicate'];
        $cols = implode(', ', array_map(
            static fn (string $col): string => "(CASE WHEN ({$predicate}) THEN ({$col}) END)",
            self::splitSqlColumns($index['columns']),
        ));

        return $index['prefix'].$cols.')'.($index['afterPredicate'] ?? '');
    }

    private static function matchingParen(string $masked, int $openAt): int
    {
        $depth = 0;
        $len = strlen($masked);
        for ($i = $openAt; $i < $len; $i++) {
            if ($masked[$i] === '(') {
                $depth++;
            } elseif ($masked[$i] === ')') {
                $depth--;
                if ($depth === 0) {
                    return $i;
                }
            }
        }

        return -1;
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
    private static function buildWhere(array $conditions): array
    {
        if ($conditions === []) {
            return ['clause' => '', 'values' => []];
        }
        $parts = [];
        $values = [];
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
                    $parts[] = "\"{$field}\" {$op} ?";
                    $values[] = $val;
                    break;
                case 'in':
                case 'not_in':
                    if (! is_array($val) || ! array_is_list($val)) {
                        throw new InvalidArgumentException("'{$op}' operator requires an array value (field \"{$field}\")");
                    }
                    if ($val === []) {
                        $parts[] = $op === 'in' ? '1 = 0' : '1 = 1';
                        break;
                    }
                    $ph = implode(', ', array_fill(0, count($val), '?'));
                    $kw = $op === 'in' ? 'IN' : 'NOT IN';
                    $parts[] = "\"{$field}\" {$kw} ({$ph})";
                    foreach ($val as $item) {
                        $values[] = $item;
                    }
                    break;
                case 'like':
                    $parts[] = "LOWER(\"{$field}\") LIKE LOWER(?) ESCAPE '\\'";
                    $values[] = $val;
                    break;
                case 'ilike':
                    $parts[] = "LOWER(\"{$field}\") LIKE LOWER(?) ESCAPE '\\'";
                    $values[] = '%'.addcslashes((string) $val, '%_\\').'%';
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
