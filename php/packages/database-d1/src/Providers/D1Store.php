<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeInterface;
use DateTimeZone;
use InvalidArgumentException;
use Molecule\Core\DataStore;
use Ramsey\Uuid\Uuid;
use RuntimeException;
use Throwable;

final class D1Store implements DataStore
{
    /** @var array<string,array{support:string,note:string}> */
    public const array SQL_CAPABILITIES = [
        'fk-referential-action' => [
            'support' => 'native',
            'note' => 'D1 runs SQLite, whose engine enforces the action; D1 schema is applied out of band with `wrangler d1 migrations apply`, so the bond itself sets no pragma.',
        ],
        'partial-index' => [
            'support' => 'native',
            'note' => 'D1 runs SQLite and supports partial indexes; the statement applies as written.',
        ],
        'unique-partial-index' => [
            'support' => 'native',
            'note' => 'D1 runs SQLite and supports UNIQUE partial indexes; only rows matching the predicate are constrained.',
        ],
    ];

    private const string SAFE_IDENTIFIER = '/^[a-zA-Z_][a-zA-Z0-9_-]*$/D';

    private const int STATEMENT_IN_MESSAGE_CAP = 200;

    private object $database;

    /** @var array<string,bool> */
    private array $hasIdColumnCache = [];

    /** @param array{database?:object} $config */
    public function __construct(array $config)
    {
        $db = $config['database'] ?? null;
        if (! is_object($db) || ! method_exists($db, 'prepare')) {
            throw new RuntimeException(
                "D1 provider: `database` must be a D1 binding (e.g. env.DB). Bindings arrive per-invocation on `env` \u{2014} pass it in when wiring the bond.",
            );
        }
        $this->database = $db;
    }

    /**
     * @param  list<mixed>  $values
     * @return array{text:string,values:list<mixed>}
     */
    public static function convertPlaceholders(string $text, array $values = []): array
    {
        $named = [];
        $hasQuestionMark = false;
        $convertedText = self::rewriteSqlCode($text, static function (string $code) use (&$named, &$hasQuestionMark): string {
            if (str_contains($code, '?')) {
                $hasQuestionMark = true;
            }

            return (string) preg_replace_callback('/(?<![\w$\x{0080}-\x{FFFF}])\$(\d+)/u', static function (array $m) use (&$named): string {
                $named[] = (int) $m[1];

                return '?';
            }, $code);
        });

        if ($named !== [] && $hasQuestionMark) {
            throw new InvalidArgumentException('Use either $N or ? placeholders in one statement.');
        }
        if ($values === []) {
            return ['text' => $convertedText, 'values' => []];
        }
        if ($named === []) {
            return ['text' => $text, 'values' => $hasQuestionMark ? $values : []];
        }

        $unbound = array_values(array_unique(array_filter(
            $named,
            static fn (int $idx): bool => $idx < 1 || $idx > count($values),
        )));
        sort($unbound);
        if ($unbound !== []) {
            $because = $unbound[0] < 1 ? 'placeholders are $1-based' : 'every $N placeholder needs a matching value';
            $list = implode(', ', array_map(static fn (int $i): string => "\${$i}", $unbound));
            throw new InvalidArgumentException(
                'bind message supplies '.count($values)." parameters, but the SQL names {$list} with no value \u{2014} {$because}. SQL: {$text}",
            );
        }

        $maxIndex = max($named);
        if (count($values) > $maxIndex) {
            $unused = range($maxIndex + 1, count($values));
            $list = implode(', ', array_map(static fn (int $pos): string => "value {$pos}", $unused));
            $verb = count($unused) === 1 ? 'has' : 'have';
            throw new InvalidArgumentException(
                'bind message supplies '.count($values)." parameters, but the statement requires only {$maxIndex} \u{2014} {$list} {$verb} no \$N placeholder. SQL: {$text}",
            );
        }

        return [
            'text' => $convertedText,
            'values' => array_map(static fn (int $idx): mixed => $values[$idx - 1], $named),
        ];
    }

    public static function coerceSqliteParam(mixed $value): mixed
    {
        if ($value === null) {
            return null;
        }
        if (is_bool($value)) {
            return $value ? 1 : 0;
        }
        if (is_int($value) || is_float($value) || is_string($value)) {
            return $value;
        }
        if ($value instanceof DateTimeInterface) {
            return \DateTimeImmutable::createFromInterface($value)->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
        }
        if (is_array($value) || is_object($value)) {
            return json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
        }

        return $value;
    }

    /**
     * @param  list<mixed>  $values
     * @return array{rows:list<array<string,mixed>>,rowCount:int}
     */
    public function query(string $sql, array $values = []): array
    {
        $converted = self::convertPlaceholders($sql, $values);
        $coerced = array_map(self::coerceSqliteParam(...), $converted['values']);
        try {
            if (! method_exists($this->database, 'prepare')) {
                throw new RuntimeException('D1 binding is missing prepare().');
            }
            $stmt = $this->database->prepare($converted['text']);
            if (! is_object($stmt) || ! method_exists($stmt, 'bind')) {
                throw new RuntimeException('D1 prepare() must return a prepared statement object.');
            }
            $bound = $stmt->bind(...$coerced);
            if (! is_object($bound) || ! method_exists($bound, 'all')) {
                throw new RuntimeException('D1 bind() must return a bound statement object.');
            }
            $res = $bound->all();
            $rowsRaw = is_array($res) && is_array($res['results'] ?? null) ? $res['results'] : [];
            /** @var list<array<string,mixed>> $rows */
            $rows = array_values(array_map(static fn (mixed $r): array => is_array($r) ? $r : (array) $r, $rowsRaw));
            $meta = is_array($res) && is_array($res['meta'] ?? null) ? $res['meta'] : [];
            $changes = is_numeric($meta['changes'] ?? null) ? (int) $meta['changes'] : 0;

            return ['rows' => $rows, 'rowCount' => count($rows) > 0 ? count($rows) : $changes];
        } catch (Throwable $error) {
            $oneLine = substr(trim((string) preg_replace('/\s+/', ' ', $converted['text'])), 0, self::STATEMENT_IN_MESSAGE_CAP);
            $msg = $error->getMessage();
            if (! str_contains($msg, " \u{2014} in: ")) {
                throw new RuntimeException("{$msg} \u{2014} in: {$oneLine}", (int) $error->getCode(), $error);
            }
            throw $error;
        }
    }

    public function connect(): self
    {
        return $this;
    }

    public function release(): void {}

    public function end(): void {}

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
        $res = $this->queryOn($table, trim("SELECT COUNT(*) AS \"count\" FROM \"{$table}\" {$clause}"), $values);

        return (int) ($res['rows'][0]['count'] ?? 0);
    }

    public function create(string $table, array $data): array
    {
        self::assertSafeIdentifier($table);
        if (! isset($data['id']) && $this->tableHasIdColumn($table)) {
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

        return ['data' => $res['rows'][0] ?? null, 'affected' => $res['rowCount']];
    }

    public function updateById(string $table, string|int $id, array $data): array
    {
        self::assertSafeIdentifier($table);
        $keys = array_keys($data);
        if ($keys === []) {
            $existing = $this->queryOn($table, "SELECT * FROM \"{$table}\" WHERE \"id\" = ? LIMIT 1", [$id]);

            return ['data' => $existing['rows'][0] ?? null, 'affected' => $existing['rowCount']];
        }
        foreach ($keys as $k) {
            self::assertSafeIdentifier((string) $k);
        }
        $setClauses = implode(', ', array_map(static fn (string $k): string => "\"{$k}\" = ?", $keys));
        $values = [...array_values($data), $id];

        $res = $this->queryOn($table, "UPDATE \"{$table}\" SET {$setClauses} WHERE \"id\" = ? RETURNING *", $values);

        return ['data' => $res['rows'][0] ?? null, 'affected' => $res['rowCount']];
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

        return ['data' => null, 'affected' => $res['rowCount']];
    }

    public function deleteById(string $table, string|int $id): array
    {
        self::assertSafeIdentifier($table);
        $res = $this->queryOn($table, "DELETE FROM \"{$table}\" WHERE \"id\" = ?", [$id]);

        return ['data' => null, 'affected' => $res['rowCount']];
    }

    public function deleteMany(string $table, array $where): array
    {
        if ($where === []) {
            throw new InvalidArgumentException('deleteMany requires at least one WHERE condition to prevent accidental full-table deletes');
        }
        self::assertSafeIdentifier($table);
        ['clause' => $clause, 'values' => $values] = self::buildWhere($where);
        $res = $this->queryOn($table, "DELETE FROM \"{$table}\" {$clause}", $values);

        return ['data' => null, 'affected' => $res['rowCount']];
    }

    private function tableHasIdColumn(string $table): bool
    {
        if (array_key_exists($table, $this->hasIdColumnCache)) {
            return $this->hasIdColumnCache[$table];
        }
        $res = $this->query("SELECT type, pk FROM pragma_table_info(?) WHERE name = 'id' LIMIT 1", [$table]);
        $col = $res['rows'][0] ?? null;
        $isRowid = $col !== null
            && ((int) ($col['pk'] ?? 0)) > 0
            && preg_match('/^INTEGER$/iD', trim((string) ($col['type'] ?? ''))) === 1;
        $has = $col !== null && ! $isRowid;
        $this->hasIdColumnCache[$table] = $has;

        return $has;
    }

    /**
     * @param  list<mixed>  $values
     * @return array{rows:list<array<string,mixed>>,rowCount:int}
     */
    private function queryOn(string $table, string $sql, array $values = []): array
    {
        try {
            return $this->query($sql, $values);
        } catch (Throwable $error) {
            $msg = $error->getMessage();
            if (
                preg_match('/no such column|has no column named|no such table/i', $msg) === 1
                && ! str_contains($msg, "(table \"{$table}\")")
            ) {
                throw new RuntimeException("{$msg} (table \"{$table}\")", (int) $error->getCode(), $error);
            }
            throw $error;
        }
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

    /** @param callable(string):string $transform */
    private static function rewriteSqlCode(string $sql, callable $transform): string
    {
        $out = '';
        $codeStart = 0;
        $len = strlen($sql);
        $i = 0;
        while ($i < $len) {
            $ch = $sql[$i];
            if ($ch === '-' && ($sql[$i + 1] ?? '') === '-') {
                $out .= $transform(substr($sql, $codeStart, $i - $codeStart));
                $start = $i;
                $i += 2;
                while ($i < $len && $sql[$i] !== "\n" && $sql[$i] !== "\r") {
                    $i++;
                }
                $out .= substr($sql, $start, $i - $start);
                $codeStart = $i;
            } elseif ($ch === '/' && ($sql[$i + 1] ?? '') === '*') {
                $out .= $transform(substr($sql, $codeStart, $i - $codeStart));
                $start = $i;
                $i += 2;
                while ($i < $len && ! ($sql[$i] === '*' && ($sql[$i + 1] ?? '') === '/')) {
                    $i++;
                }
                $i = min($len, $i + 2);
                $out .= substr($sql, $start, $i - $start);
                $codeStart = $i;
            } elseif ($ch === "'" || $ch === '"') {
                $out .= $transform(substr($sql, $codeStart, $i - $codeStart));
                $start = $i;
                $i++;
                while ($i < $len) {
                    if ($sql[$i] === $ch) {
                        $i++;
                        if (($sql[$i] ?? '') === $ch) {
                            $i++;
                        } else {
                            break;
                        }
                    } else {
                        $i++;
                    }
                }
                $out .= substr($sql, $start, $i - $start);
                $codeStart = $i;
            } else {
                $i++;
            }
        }
        $out .= $transform(substr($sql, $codeStart));

        return $out;
    }
}
