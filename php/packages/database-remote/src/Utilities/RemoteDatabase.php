<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Molecule\Core\PublicIp;
use PDO;
use PDOException;
use Throwable;

/**
 * Remote user-supplied database connector (PostgreSQL / MySQL / SQLite) with
 * URL validation, SSRF protection, SQLite root containment, and readonly SQL sniff.
 */
final class RemoteDatabase
{
    public const int DEFAULT_TIMEOUT_MS = 30_000;

    public const int DEFAULT_MAX_ROWS = 1_000;

    public const int DEFAULT_POOL_SIZE = 4;

    /** @var array<string,true> */
    private const array MUTATING_VERBS = [
        'INSERT' => true,
        'UPDATE' => true,
        'DELETE' => true,
        'REPLACE' => true,
        'MERGE' => true,
        'TRUNCATE' => true,
        'CREATE' => true,
        'DROP' => true,
        'ALTER' => true,
        'RENAME' => true,
        'GRANT' => true,
        'REVOKE' => true,
        'CALL' => true,
        'EXEC' => true,
        'EXECUTE' => true,
        'COPY' => true,
        'LOAD' => true,
        'IMPORT' => true,
        'ATTACH' => true,
        'DETACH' => true,
        'VACUUM' => true,
        'REINDEX' => true,
        'CLUSTER' => true,
        'COMMENT' => true,
        'LOCK' => true,
        'NOTIFY' => true,
    ];

    /** @var array<string,true> */
    private const array READ_VERBS = [
        'SELECT' => true,
        'WITH' => true,
        'EXPLAIN' => true,
        'SHOW' => true,
        'DESCRIBE' => true,
        'DESC' => true,
        'PRAGMA' => true,
        'VALUES' => true,
        'TABLE' => true,
    ];

    /** @var array<string,true> */
    private const array PG_TLS = [
        'disable' => true,
        'prefer' => true,
        'require' => true,
        'verify-ca' => true,
        'verify-full' => true,
    ];

    /** @var array<string,list<string>> */
    private const array SCHEMES = [
        'postgresql' => ['postgres:', 'postgresql:'],
        'mysql' => ['mysql:', 'mariadb:'],
    ];

    public function __construct() {}

    public static function isMutating(string $sql): bool
    {
        $stripped = self::stripLeadingCommentsAndWhitespace($sql);
        if ($stripped === '') {
            return false;
        }
        if (preg_match('/^[A-Za-z_]+/', $stripped, $m) !== 1) {
            return false;
        }
        $verb = strtoupper($m[0]);
        if (isset(self::MUTATING_VERBS[$verb])) {
            return true;
        }

        return ! isset(self::READ_VERBS[$verb]);
    }

    /**
     * Validate a PostgreSQL or MySQL connection URL, resolve/judge host against
     * public IP rules, and return a pinned connection target.
     *
     * @param  'postgresql'|'mysql'  $engine
     * @param  array{allowPrivateNetworks?:bool,resolve?:callable(string):list<array{address:string,family:int}>}  $options
     * @return array{connectionString:string,ssl?:array{rejectUnauthorized:bool,serverName:string}}
     */
    public static function serverTarget(string $url, string $engine, array $options = []): array
    {
        $parsed = self::parseServerUrl($url);
        if ($parsed === null) {
            throw new RemoteDbError(
                'invalid-config',
                'connection.url must be a URL that names one server, such as postgresql://user:password@host:5432/database.',
            );
        }

        $allowedSchemes = self::SCHEMES[$engine];
        if (! in_array($parsed['protocol'], $allowedSchemes, true)) {
            $shown = implode(' or ', array_map(static fn (string $s): string => '"'.$s.'//"', $allowedSchemes));
            $suffix = $engine === 'postgresql'
                ? 'The Postgres driver opens a socket on this machine for a "socket://" URL, so no other scheme is accepted.'
                : 'No other scheme is accepted.';
            throw new RemoteDbError('invalid-config', "connection.url must start with {$shown}. {$suffix}");
        }

        $rawHost = preg_replace('/^\[|\]$/', '', $parsed['hostname']) ?? $parsed['hostname'];
        if (preg_match('/%(?![0-9a-fA-F]{2})/', $rawHost) === 1) {
            throw new RemoteDbError('invalid-config', 'connection.url must name a server host.');
        }
        $host = rawurldecode($rawHost);
        if (str_contains($host, ',')) {
            throw new RemoteDbError(
                'invalid-config',
                'connection.url names several servers. This utility connects to one, so use a URL with a single server.',
            );
        }
        if ($host === '' || str_contains($host, '/') || str_contains($host, '\\')) {
            throw new RemoteDbError(
                'invalid-config',
                'connection.url must name a server host. A path or a Unix socket is not accepted.',
            );
        }

        /** @var list<array{0:string,1:string}> $settings */
        $settings = [];
        /** @var array<string,true> $seen */
        $seen = [];
        /** @var array{rejectUnauthorized:bool,serverName:string}|null $ssl */
        $ssl = null;

        foreach ($parsed['queryParams'] as [$key, $value]) {
            if (isset($seen[$key])) {
                throw new RemoteDbError('invalid-config', "connection.url carries \"{$key}\" more than once.");
            }
            $seen[$key] = true;

            $kept = self::keptSetting($key, $value, $engine, $host);
            if ($kept['ssl'] !== null) {
                $ssl = $kept['ssl'];
            }
            if ($kept['setting'] !== null) {
                $settings[] = $kept['setting'];
            }
            if ($kept['ssl'] === null && $kept['setting'] === null) {
                $only = $engine === 'postgresql' ? 'Only sslmode is kept.' : 'Only ssl is kept.';
                throw new RemoteDbError(
                    'invalid-config',
                    "connection.url carries a setting this utility does not pass to the driver: \"{$key}\". {$only} Put anything else in the database user's own settings.",
                );
            }
        }

        $allowPrivate = ($options['allowPrivateNetworks'] ?? false) === true;
        $address = $allowPrivate ? null : self::publicAddress($host, $options['resolve'] ?? null);

        $targetHost = $address !== null
            ? ($address['family'] === 6 ? '['.$address['address'].']' : $address['address'])
            : $parsed['hostname'];

        $auth = '';
        if ($parsed['username'] !== '' || $parsed['password'] !== '') {
            $auth = $parsed['username'].($parsed['password'] !== '' ? ':'.$parsed['password'] : '').'@';
        }
        $port = $parsed['port'] !== '' ? ':'.$parsed['port'] : '';
        $query = '';
        if ($settings !== []) {
            $pairs = [];
            foreach ($settings as [$k, $v]) {
                $pairs[] = self::encodeSearchParam($k).'='.self::encodeSearchParam($v);
            }
            $query = '?'.implode('&', $pairs);
        }

        $connectionString = $parsed['protocol'].'//'.$auth.$targetHost.$port.$parsed['pathname'].$query;
        $out = ['connectionString' => $connectionString];
        if ($ssl !== null) {
            $out['ssl'] = $ssl;
        }

        return $out;
    }

    /**
     * Validate a SQLite file path against allowed root directories.
     *
     * @param  list<string>  $roots
     */
    public static function sqliteFileWithin(string $url, array $roots): string
    {
        if ($url === ':memory:') {
            return $url;
        }
        if ($roots === []) {
            throw new RemoteDbError(
                'invalid-config',
                'SQLite files are refused until the app names the directories they may live in. Pass `sqliteRoots` to connectRemote.',
            );
        }

        $file = self::realPathRecursive(self::resolvePath($url));
        $inside = false;
        foreach ($roots as $root) {
            $base = self::realPathRecursive(self::resolvePath($root));
            if ($file === $base || str_starts_with($file, $base.DIRECTORY_SEPARATOR)) {
                $inside = true;
                break;
            }
        }
        if (! $inside) {
            throw new RemoteDbError('invalid-config', 'The SQLite file is outside the directories named in `sqliteRoots`.');
        }

        return $file;
    }

    public static function quoteIdentifier(string $name): string
    {
        return '"'.str_replace('"', '""', $name).'"';
    }

    /** @param array<string,mixed> $meta */
    public static function metaString(array $meta, string $key): ?string
    {
        $val = $meta[$key] ?? null;

        return is_string($val) ? $val : null;
    }

    public static function parseMysqlDatabase(string $uri): string
    {
        $parsed = self::parseServerUrl($uri);
        if ($parsed === null) {
            return '';
        }
        $path = $parsed['pathname'];
        if ($path === '' || $path === '/') {
            return '';
        }

        return rawurldecode(str_starts_with($path, '/') ? substr($path, 1) : $path);
    }

    /**
     * @param  list<array{index_name:string,column_name:string,is_unique:bool}>  $rows
     * @return list<array{name:string,columns:list<string>,unique:bool}>
     */
    public static function collectIndexes(array $rows): array
    {
        /** @var array<string,array{name:string,columns:list<string>,unique:bool}> $map */
        $map = [];
        foreach ($rows as $row) {
            $name = $row['index_name'];
            if (! isset($map[$name])) {
                $map[$name] = [
                    'name' => $name,
                    'columns' => [],
                    'unique' => $row['is_unique'],
                ];
            }
            $map[$name]['columns'][] = $row['column_name'];
        }

        return array_values($map);
    }

    /**
     * @param  list<array{constraint_name:string,column_name:string,foreign_schema:string,foreign_table:string,foreign_column:string}>  $rows
     * @return list<array{name:string,columns:list<string>,referencedSchema:string,referencedTable:string,referencedColumns:list<string>}>
     */
    public static function collectForeignKeys(array $rows): array
    {
        /** @var array<string,array{name:string,columns:list<string>,referencedSchema:string,referencedTable:string,referencedColumns:list<string>}> $map */
        $map = [];
        foreach ($rows as $row) {
            $name = $row['constraint_name'];
            if (! isset($map[$name])) {
                $map[$name] = [
                    'name' => $name,
                    'columns' => [],
                    'referencedSchema' => $row['foreign_schema'],
                    'referencedTable' => $row['foreign_table'],
                    'referencedColumns' => [],
                ];
            }
            $map[$name]['columns'][] = $row['column_name'];
            $map[$name]['referencedColumns'][] = $row['foreign_column'];
        }

        return array_values($map);
    }

    /**
     * Connect to a user-supplied PostgreSQL, MySQL, or SQLite database.
     *
     * @param  array{url?:mixed,type?:mixed,readonly?:bool,poolSize?:int}  $connection
     * @param  array{pgPoolFactory?:callable(array<string,mixed>):object,mysqlPoolFactory?:callable(array<string,mixed>):object,sqliteFactory?:callable(string,array{readonly:bool}):mixed,resolve?:callable(string):list<array{address:string,family:int}>}  $hooks
     * @param  array{allowPrivateNetworks?:bool,sqliteRoots?:list<string>}  $options
     */
    public static function connectRemote(array $connection, array $hooks = [], array $options = []): RemoteDb
    {
        $url = $connection['url'] ?? null;
        if (! is_string($url) || $url === '') {
            throw new RemoteDbError('invalid-config', 'connection.url is required');
        }
        $type = $connection['type'] ?? '';
        $readonly = ($connection['readonly'] ?? false) === true;
        $poolSize = isset($connection['poolSize']) ? (int) $connection['poolSize'] : self::DEFAULT_POOL_SIZE;

        if ($type === 'postgresql') {
            $target = self::serverTarget($url, 'postgresql', [
                'allowPrivateNetworks' => $options['allowPrivateNetworks'] ?? false,
                ...(isset($hooks['resolve']) ? ['resolve' => $hooks['resolve']] : []),
            ]);
            try {
                if (isset($hooks['pgPoolFactory'])) {
                    $cfg = [
                        'connectionString' => $target['connectionString'],
                        'max' => $poolSize,
                    ];
                    if (isset($target['ssl'])) {
                        $cfg['ssl'] = $target['ssl'];
                    }
                    $pool = ($hooks['pgPoolFactory'])($cfg);
                } else {
                    $pool = self::openPdoFromUrl($target['connectionString'], 'pgsql');
                }
            } catch (RemoteDbError $e) {
                throw $e;
            } catch (Throwable $e) {
                throw new RemoteDbError('connection-failed', 'Postgres connect failed: '.$e->getMessage(), $e);
            }

            if ($pool instanceof PDO) {
                return self::createPgRemoteDb($pool, $readonly);
            }
            try {
                if (method_exists($pool, 'connect')) {
                    $probe = $pool->connect();
                    if (is_object($probe) && method_exists($probe, 'release')) {
                        try {
                            $probe->release();
                        } catch (Throwable) {
                        }
                    }
                }
            } catch (Throwable $e) {
                if (method_exists($pool, 'end')) {
                    try {
                        $pool->end();
                    } catch (Throwable) {
                    }
                }
                throw new RemoteDbError('connection-failed', 'Postgres connect failed: '.$e->getMessage(), $e);
            }

            return self::createPgRemoteDb($pool, $readonly);
        }

        if ($type === 'mysql') {
            $target = self::serverTarget($url, 'mysql', [
                'allowPrivateNetworks' => $options['allowPrivateNetworks'] ?? false,
                ...(isset($hooks['resolve']) ? ['resolve' => $hooks['resolve']] : []),
            ]);
            try {
                if (isset($hooks['mysqlPoolFactory'])) {
                    $pool = ($hooks['mysqlPoolFactory'])([
                        'uri' => $target['connectionString'],
                        'connectionLimit' => $poolSize,
                        'multipleStatements' => false,
                    ]);
                } else {
                    $pool = self::openPdoFromUrl($target['connectionString'], 'mysql');
                }
            } catch (RemoteDbError $e) {
                throw $e;
            } catch (Throwable $e) {
                throw new RemoteDbError('connection-failed', 'MySQL connect failed: '.$e->getMessage(), $e);
            }

            if (! $pool instanceof PDO) {
                try {
                    if (method_exists($pool, 'query')) {
                        $pool->query('SELECT 1', []);
                    }
                } catch (Throwable $e) {
                    if (method_exists($pool, 'end')) {
                        try {
                            $pool->end();
                        } catch (Throwable) {
                        }
                    }
                    throw new RemoteDbError('connection-failed', 'MySQL connect failed: '.$e->getMessage(), $e);
                }
            }

            return self::createMysqlRemoteDb($pool, self::parseMysqlDatabase($target['connectionString']), $readonly);
        }

        if ($type === 'sqlite') {
            $file = self::sqliteFileWithin($url, $options['sqliteRoots'] ?? []);
            try {
                if (isset($hooks['sqliteFactory'])) {
                    $db = ($hooks['sqliteFactory'])($file, ['readonly' => $readonly]);
                } else {
                    $dsn = $file === ':memory:' ? 'sqlite::memory:' : 'sqlite:'.$file;
                    $db = new PDO($dsn, null, null, [
                        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                    ]);
                }

                return self::createSqliteRemoteDb($db, $readonly);
            } catch (RemoteDbError $e) {
                throw $e;
            } catch (Throwable $e) {
                throw new RemoteDbError('connection-failed', 'SQLite open failed: '.$e->getMessage(), $e);
            }
        }

        throw new RemoteDbError('unsupported-type', 'Unsupported remote database type: '.(is_scalar($type) ? (string) $type : get_debug_type($type)));
    }

    public static function createSqliteRemoteDb(mixed $db, bool $readonly): RemoteDb
    {
        return new class($db, $readonly) implements RemoteDb
        {
            private bool $connected = true;

            public function __construct(
                private mixed $db,
                private readonly bool $readonly,
            ) {}

            public function type(): string
            {
                return 'sqlite';
            }

            public function isReadonly(): bool
            {
                return $this->readonly;
            }

            public function listSchemas(): array
            {
                $this->ensureConnected();

                return [['name' => 'main']];
            }

            public function listTables(?string $schema = null): array
            {
                $this->ensureConnected();
                $result = $this->runQuery("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name");
                $tables = [];
                foreach ($result['rows'] as $row) {
                    $name = $row['name'] ?? null;
                    if (! is_string($name) || str_starts_with($name, 'sqlite_')) {
                        continue;
                    }
                    $tables[] = [
                        'schema' => 'main',
                        'name' => $name,
                        'type' => ($row['type'] ?? '') === 'view' ? 'view' : 'table',
                    ];
                }

                return $tables;
            }

            public function describeTable(string $schemaName, string $tableName): array
            {
                $this->ensureConnected();
                $exists = $this->runQuery(
                    "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?",
                    [$tableName],
                );
                if ($exists['rows'] === []) {
                    throw new RemoteDbError('table-not-found', "Table not found: main.{$tableName}");
                }

                $quoted = RemoteDatabase::quoteIdentifier($tableName);
                $colsRes = $this->runQuery("PRAGMA table_info({$quoted})");
                $columns = [];
                foreach ($colsRes['rows'] as $row) {
                    $col = [
                        'name' => (string) ($row['name'] ?? ''),
                        'dataType' => (string) ($row['type'] ?? ''),
                        'nullable' => ((int) ($row['notnull'] ?? 0)) === 0,
                        'primaryKey' => ((int) ($row['pk'] ?? 0)) > 0,
                    ];
                    if (array_key_exists('dflt_value', $row) && $row['dflt_value'] !== null) {
                        $col['defaultValue'] = (string) $row['dflt_value'];
                    }
                    $columns[] = $col;
                }

                $indexListRes = $this->runQuery("PRAGMA index_list({$quoted})");
                $indexes = [];
                foreach ($indexListRes['rows'] as $row) {
                    $indexName = (string) ($row['name'] ?? '');
                    $indexInfoRes = $this->runQuery('PRAGMA index_info('.RemoteDatabase::quoteIdentifier($indexName).')');
                    $idxCols = [];
                    foreach ($indexInfoRes['rows'] as $info) {
                        $idxCols[] = (string) ($info['name'] ?? '');
                    }
                    $indexes[] = [
                        'name' => $indexName,
                        'unique' => ((int) ($row['unique'] ?? 0)) === 1,
                        'columns' => $idxCols,
                    ];
                }

                $fkRes = $this->runQuery("PRAGMA foreign_key_list({$quoted})");
                /** @var array<string,array{name:string,columns:list<string>,referencedTable:string,referencedColumns:list<string>}> $fkMap */
                $fkMap = [];
                foreach ($fkRes['rows'] as $row) {
                    $id = (string) ($row['id'] ?? '0');
                    if (! isset($fkMap[$id])) {
                        $fkMap[$id] = [
                            'name' => "fk_{$id}",
                            'columns' => [],
                            'referencedTable' => (string) ($row['table'] ?? ''),
                            'referencedColumns' => [],
                        ];
                    }
                    $fkMap[$id]['columns'][] = (string) ($row['from'] ?? '');
                    $fkMap[$id]['referencedColumns'][] = (string) ($row['to'] ?? '');
                }

                return [
                    'schema' => 'main',
                    'name' => $tableName,
                    'columns' => $columns,
                    'indexes' => $indexes,
                    'foreignKeys' => array_values($fkMap),
                ];
            }

            public function runQuery(string $sql, array $params = [], array $opts = []): array
            {
                $this->ensureConnected();
                if ($this->readonly && RemoteDatabase::isMutating($sql)) {
                    throw new RemoteDbError(
                        'readonly-violation',
                        'RemoteDb opened in readonly mode rejected a mutating statement',
                    );
                }

                $timeoutMs = $opts['timeoutMs'] ?? RemoteDatabase::DEFAULT_TIMEOUT_MS;
                $maxRows = $opts['maxRows'] ?? RemoteDatabase::DEFAULT_MAX_ROWS;
                $start = hrtime(true);

                try {
                    if ($this->db instanceof PDO) {
                        $stmt = $this->db->prepare($sql);
                        $stmt->execute($params);
                        $colCount = $stmt->columnCount();
                        if ($colCount > 0) {
                            /** @var list<array<string,mixed>> $allRows */
                            $allRows = $stmt->fetchAll(PDO::FETCH_ASSOC);
                            $elapsed = (int) round((hrtime(true) - $start) / 1_000_000);
                            if ($elapsed > $timeoutMs) {
                                throw new RemoteDbError('timeout', "SQLite query exceeded {$timeoutMs}ms timeout (took {$elapsed}ms)");
                            }
                            $truncated = count($allRows) > $maxRows;
                            $rows = $truncated ? array_slice($allRows, 0, $maxRows) : $allRows;
                            $columns = [];
                            for ($i = 0; $i < $colCount; $i++) {
                                $meta = $stmt->getColumnMeta($i);
                                $col = ['name' => is_array($meta) ? $meta['name'] : "col_{$i}"];
                                $declType = is_array($meta) ? RemoteDatabase::metaString($meta, 'sqlite:decl_type') : null;
                                if ($declType !== null && $declType !== '') {
                                    $col['dataType'] = $declType;
                                }
                                $columns[] = $col;
                            }
                            $result = [
                                'columns' => $columns,
                                'rows' => $rows,
                                'rowCount' => count($rows),
                                'executionTimeMs' => $elapsed,
                            ];
                            if ($truncated) {
                                $result['truncated'] = true;
                            }

                            return $result;
                        }

                        $changes = $stmt->rowCount();
                        $elapsed = (int) round((hrtime(true) - $start) / 1_000_000);
                        if ($elapsed > $timeoutMs) {
                            throw new RemoteDbError('timeout', "SQLite query exceeded {$timeoutMs}ms timeout (took {$elapsed}ms)");
                        }

                        return [
                            'columns' => [],
                            'rows' => [],
                            'rowCount' => $changes,
                            'executionTimeMs' => $elapsed,
                        ];
                    }

                    if (is_object($this->db) && method_exists($this->db, 'prepare')) {
                        $stmt = $this->db->prepare($sql);
                        if (is_object($stmt) && ($stmt->reader ?? false) === true) {
                            /** @var list<array<string,mixed>> $allRows */
                            $allRows = method_exists($stmt, 'all') ? $stmt->all(...$params) : [];
                            $elapsed = (int) round((hrtime(true) - $start) / 1_000_000);
                            if ($elapsed > $timeoutMs) {
                                throw new RemoteDbError('timeout', "SQLite query exceeded {$timeoutMs}ms timeout (took {$elapsed}ms)");
                            }
                            $truncated = count($allRows) > $maxRows;
                            $rows = $truncated ? array_slice($allRows, 0, $maxRows) : $allRows;
                            $columns = [];
                            if (method_exists($stmt, 'columns')) {
                                foreach ($stmt->columns() as $colMeta) {
                                    if (! is_array($colMeta)) {
                                        continue;
                                    }
                                    $col = ['name' => (string) ($colMeta['name'] ?? '')];
                                    if (isset($colMeta['type']) && is_string($colMeta['type']) && $colMeta['type'] !== '') {
                                        $col['dataType'] = $colMeta['type'];
                                    }
                                    $columns[] = $col;
                                }
                            }
                            $result = [
                                'columns' => $columns,
                                'rows' => $rows,
                                'rowCount' => count($rows),
                                'executionTimeMs' => $elapsed,
                            ];
                            if ($truncated) {
                                $result['truncated'] = true;
                            }

                            return $result;
                        }
                        $info = is_object($stmt) && method_exists($stmt, 'run') ? $stmt->run(...$params) : [];
                        $elapsed = (int) round((hrtime(true) - $start) / 1_000_000);
                        if ($elapsed > $timeoutMs) {
                            throw new RemoteDbError('timeout', "SQLite query exceeded {$timeoutMs}ms timeout (took {$elapsed}ms)");
                        }
                        $changes = is_array($info) && isset($info['changes']) && is_int($info['changes']) ? $info['changes'] : 0;

                        return [
                            'columns' => [],
                            'rows' => [],
                            'rowCount' => $changes,
                            'executionTimeMs' => $elapsed,
                        ];
                    }

                    throw new RemoteDbError('query-failed', 'SQLite query failed: unsupported driver handle');
                } catch (RemoteDbError $e) {
                    throw $e;
                } catch (Throwable $e) {
                    throw new RemoteDbError('query-failed', 'SQLite query failed: '.$e->getMessage(), $e);
                }
            }

            public function disconnect(): void
            {
                if (! $this->connected) {
                    return;
                }
                $this->connected = false;
                if (is_object($this->db) && method_exists($this->db, 'close')) {
                    try {
                        $this->db->close();
                    } catch (Throwable) {
                    }
                }
                $this->db = null;
            }

            private function ensureConnected(): void
            {
                if (! $this->connected) {
                    throw new RemoteDbError('not-connected', 'RemoteDb has been disconnected');
                }
            }
        };
    }

    public static function createPgRemoteDb(object $pool, bool $readonly): RemoteDb
    {
        return new class($pool, $readonly) implements RemoteDb
        {
            private bool $connected = true;

            public function __construct(
                private ?object $pool,
                private readonly bool $readonly,
            ) {}

            public function type(): string
            {
                return 'postgresql';
            }

            public function isReadonly(): bool
            {
                return $this->readonly;
            }

            public function listSchemas(): array
            {
                $this->ensureConnected();
                $res = $this->poolQuery(
                    "SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%' ORDER BY nspname",
                );

                return array_map(
                    static fn (array $row): array => ['name' => (string) ($row['nspname'] ?? '')],
                    $res['rows'],
                );
            }

            public function listTables(?string $schema = null): array
            {
                $this->ensureConnected();
                $target = $schema ?? 'public';
                $res = $this->poolQuery(
                    'SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name',
                    [$target],
                );

                return array_map(
                    static fn (array $row): array => [
                        'schema' => (string) ($row['table_schema'] ?? $target),
                        'name' => (string) ($row['table_name'] ?? ''),
                        'type' => ($row['table_type'] ?? '') === 'VIEW' ? 'view' : 'table',
                    ],
                    $res['rows'],
                );
            }

            public function describeTable(string $schemaName, string $tableName): array
            {
                $this->ensureConnected();
                $exists = $this->poolQuery(
                    'SELECT COUNT(*)::text AS count FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2',
                    [$schemaName, $tableName],
                );
                if ($exists['rows'] === [] || ((int) ($exists['rows'][0]['count'] ?? 0)) === 0) {
                    throw new RemoteDbError('table-not-found', "Table not found: {$schemaName}.{$tableName}");
                }

                $colsRes = $this->poolQuery(
                    'SELECT column_name, data_type, is_nullable, column_default, character_maximum_length FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position',
                    [$schemaName, $tableName],
                );
                $pkRes = $this->poolQuery(
                    "SELECT kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema WHERE tc.table_schema = \$1 AND tc.table_name = \$2 AND tc.constraint_type = 'PRIMARY KEY' ORDER BY kcu.ordinal_position",
                    [$schemaName, $tableName],
                );
                $pkSet = [];
                foreach ($pkRes['rows'] as $row) {
                    $pkSet[(string) ($row['column_name'] ?? '')] = true;
                }

                $columns = [];
                foreach ($colsRes['rows'] as $row) {
                    $colName = (string) ($row['column_name'] ?? '');
                    $maxLen = $row['character_maximum_length'] ?? null;
                    $dataType = $maxLen !== null
                        ? ((string) ($row['data_type'] ?? '')).'('.$maxLen.')'
                        : (string) ($row['data_type'] ?? '');
                    $col = [
                        'name' => $colName,
                        'dataType' => $dataType,
                        'nullable' => ($row['is_nullable'] ?? '') === 'YES',
                        'primaryKey' => isset($pkSet[$colName]),
                    ];
                    if (isset($row['column_default'])) {
                        $col['defaultValue'] = (string) $row['column_default'];
                    }
                    $columns[] = $col;
                }

                $idxRes = $this->poolQuery(
                    'SELECT i.relname AS index_name, a.attname AS column_name, ix.indisunique AS is_unique, k.n AS ordinality FROM pg_class t JOIN pg_index ix ON ix.indrelid = t.oid JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_namespace n ON n.oid = t.relnamespace JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, n) ON TRUE JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum WHERE n.nspname = $1 AND t.relname = $2 ORDER BY i.relname, k.n',
                    [$schemaName, $tableName],
                );
                $indexes = RemoteDatabase::collectIndexes(array_map(
                    static fn (array $row): array => [
                        'index_name' => (string) ($row['index_name'] ?? ''),
                        'column_name' => (string) ($row['column_name'] ?? ''),
                        'is_unique' => (bool) ($row['is_unique'] ?? false),
                    ],
                    $idxRes['rows'],
                ));

                $fkRes = $this->poolQuery(
                    "SELECT tc.constraint_name, kcu.column_name, ccu.table_schema AS foreign_schema, ccu.table_name AS foreign_table, ccu.column_name AS foreign_column, kcu.ordinal_position FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = \$1 AND tc.table_name = \$2 ORDER BY tc.constraint_name, kcu.ordinal_position",
                    [$schemaName, $tableName],
                );
                $foreignKeys = RemoteDatabase::collectForeignKeys(array_map(
                    static fn (array $row): array => [
                        'constraint_name' => (string) ($row['constraint_name'] ?? ''),
                        'column_name' => (string) ($row['column_name'] ?? ''),
                        'foreign_schema' => (string) ($row['foreign_schema'] ?? ''),
                        'foreign_table' => (string) ($row['foreign_table'] ?? ''),
                        'foreign_column' => (string) ($row['foreign_column'] ?? ''),
                    ],
                    $fkRes['rows'],
                ));

                return [
                    'schema' => $schemaName,
                    'name' => $tableName,
                    'columns' => $columns,
                    'indexes' => $indexes,
                    'foreignKeys' => $foreignKeys,
                ];
            }

            public function runQuery(string $sql, array $params = [], array $opts = []): array
            {
                $this->ensureConnected();
                if ($this->readonly && RemoteDatabase::isMutating($sql)) {
                    throw new RemoteDbError(
                        'readonly-violation',
                        'RemoteDb opened in readonly mode rejected a mutating statement',
                    );
                }

                $timeoutMs = max(1, (int) ($opts['timeoutMs'] ?? RemoteDatabase::DEFAULT_TIMEOUT_MS));
                $maxRows = $opts['maxRows'] ?? RemoteDatabase::DEFAULT_MAX_ROWS;
                $start = hrtime(true);

                try {
                    if ($this->pool instanceof PDO) {
                        $this->pool->exec("SET statement_timeout = {$timeoutMs}");
                        $stmt = $this->pool->prepare(self::pgPlaceholdersToQuestion($sql));
                        $stmt->execute($params);
                        $colCount = $stmt->columnCount();
                        /** @var list<array<string,mixed>> $allRows */
                        $allRows = $colCount > 0 ? $stmt->fetchAll(PDO::FETCH_ASSOC) : [];
                        $truncated = count($allRows) > $maxRows;
                        $rows = $truncated ? array_slice($allRows, 0, $maxRows) : $allRows;
                        $columns = [];
                        for ($i = 0; $i < $colCount; $i++) {
                            $meta = $stmt->getColumnMeta($i);
                            $col = ['name' => is_array($meta) ? $meta['name'] : "col_{$i}"];
                            if (is_array($meta) && isset($meta['native_type'])) {
                                $col['dataType'] = $meta['native_type'];
                            }
                            $columns[] = $col;
                        }
                        $result = [
                            'columns' => $columns,
                            'rows' => $rows,
                            'rowCount' => $colCount > 0 ? count($rows) : $stmt->rowCount(),
                            'executionTimeMs' => (int) round((hrtime(true) - $start) / 1_000_000),
                        ];
                        if ($truncated) {
                            $result['truncated'] = true;
                        }

                        return $result;
                    }

                    $client = ($this->pool !== null && method_exists($this->pool, 'connect'))
                        ? $this->pool->connect()
                        : $this->pool;
                    try {
                        if (is_object($client) && method_exists($client, 'query')) {
                            $client->query("SET statement_timeout = {$timeoutMs}");
                            $raw = $client->query($sql, $params);
                        } else {
                            throw new RemoteDbError('query-failed', 'Postgres query failed: invalid pool handle');
                        }
                        /** @var list<array<string,mixed>> $allRows */
                        $allRows = is_array($raw['rows'] ?? null) ? $raw['rows'] : [];
                        $truncated = count($allRows) > $maxRows;
                        $rows = $truncated ? array_slice($allRows, 0, $maxRows) : $allRows;
                        $columns = [];
                        foreach (is_array($raw['fields'] ?? null) ? $raw['fields'] : [] as $field) {
                            if (! is_array($field)) {
                                continue;
                            }
                            $col = ['name' => (string) ($field['name'] ?? '')];
                            if (isset($field['dataTypeID'])) {
                                $col['dataType'] = (string) $field['dataTypeID'];
                            }
                            $columns[] = $col;
                        }
                        $rowCount = isset($raw['rowCount']) && is_int($raw['rowCount']) ? $raw['rowCount'] : count($rows);
                        $result = [
                            'columns' => $columns,
                            'rows' => $rows,
                            'rowCount' => $rowCount,
                            'executionTimeMs' => (int) round((hrtime(true) - $start) / 1_000_000),
                        ];
                        if ($truncated) {
                            $result['truncated'] = true;
                        }

                        return $result;
                    } finally {
                        if (is_object($client) && method_exists($client, 'release')) {
                            try {
                                $client->release();
                            } catch (Throwable) {
                            }
                        }
                    }
                } catch (RemoteDbError $e) {
                    throw $e;
                } catch (Throwable $e) {
                    $code = preg_match('/timeout/i', $e->getMessage()) === 1 ? 'timeout' : 'query-failed';
                    throw new RemoteDbError($code, 'Postgres query failed: '.$e->getMessage(), $e);
                }
            }

            public function disconnect(): void
            {
                if (! $this->connected) {
                    return;
                }
                $this->connected = false;
                if ($this->pool !== null && method_exists($this->pool, 'end')) {
                    try {
                        $this->pool->end();
                    } catch (Throwable) {
                    }
                }
                $this->pool = null;
            }

            /**
             * @param  list<mixed>  $params
             * @return array{rows:list<array<string,mixed>>}
             */
            private function poolQuery(string $sql, array $params = []): array
            {
                if ($this->pool instanceof PDO) {
                    $stmt = $this->pool->prepare(self::pgPlaceholdersToQuestion($sql));
                    $stmt->execute($params);
                    /** @var list<array<string,mixed>> $rows */
                    $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);

                    return ['rows' => $rows];
                }
                if ($this->pool !== null && method_exists($this->pool, 'query')) {
                    /** @var array{rows?:list<array<string,mixed>>} $res */
                    $res = $this->pool->query($sql, $params);

                    return ['rows' => $res['rows'] ?? []];
                }
                throw new RemoteDbError('not-connected', 'RemoteDb has been disconnected');
            }

            private static function pgPlaceholdersToQuestion(string $sql): string
            {
                return preg_replace('/\$\d+/', '?', $sql) ?? $sql;
            }

            private function ensureConnected(): void
            {
                if (! $this->connected) {
                    throw new RemoteDbError('not-connected', 'RemoteDb has been disconnected');
                }
            }
        };
    }

    public static function createMysqlRemoteDb(object $pool, string $defaultDb, bool $readonly): RemoteDb
    {
        return new class($pool, $defaultDb, $readonly) implements RemoteDb
        {
            private bool $connected = true;

            public function __construct(
                private ?object $pool,
                private readonly string $defaultDb,
                private readonly bool $readonly,
            ) {}

            public function type(): string
            {
                return 'mysql';
            }

            public function isReadonly(): bool
            {
                return $this->readonly;
            }

            public function listSchemas(): array
            {
                $this->ensureConnected();
                $res = $this->queryRaw(
                    "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys') ORDER BY SCHEMA_NAME",
                );

                return array_map(
                    static fn (array $row): array => ['name' => (string) ($row['SCHEMA_NAME'] ?? '')],
                    $res['rows'],
                );
            }

            public function listTables(?string $schema = null): array
            {
                $this->ensureConnected();
                $target = $schema ?? $this->defaultDb;
                $res = $this->queryRaw(
                    'SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
                    [$target],
                );

                return array_map(
                    static fn (array $row): array => [
                        'schema' => (string) ($row['TABLE_SCHEMA'] ?? $target),
                        'name' => (string) ($row['TABLE_NAME'] ?? ''),
                        'type' => ($row['TABLE_TYPE'] ?? '') === 'VIEW' ? 'view' : 'table',
                    ],
                    $res['rows'],
                );
            }

            public function describeTable(string $schemaName, string $tableName): array
            {
                $this->ensureConnected();
                $exists = $this->queryRaw(
                    'SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
                    [$schemaName, $tableName],
                );
                if ($exists['rows'] === [] || ((int) ($exists['rows'][0]['count'] ?? 0)) === 0) {
                    throw new RemoteDbError('table-not-found', "Table not found: {$schemaName}.{$tableName}");
                }

                $cols = $this->queryRaw(
                    'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
                    [$schemaName, $tableName],
                );
                $columns = [];
                foreach ($cols['rows'] as $row) {
                    $col = [
                        'name' => (string) ($row['COLUMN_NAME'] ?? ''),
                        'dataType' => (string) ($row['COLUMN_TYPE'] ?? ''),
                        'nullable' => ($row['IS_NULLABLE'] ?? '') === 'YES',
                        'primaryKey' => ($row['COLUMN_KEY'] ?? '') === 'PRI',
                    ];
                    if (isset($row['COLUMN_DEFAULT'])) {
                        $col['defaultValue'] = (string) $row['COLUMN_DEFAULT'];
                    }
                    $columns[] = $col;
                }

                $idx = $this->queryRaw(
                    'SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX',
                    [$schemaName, $tableName],
                );
                $indexes = RemoteDatabase::collectIndexes(array_map(
                    static fn (array $row): array => [
                        'index_name' => (string) ($row['INDEX_NAME'] ?? ''),
                        'column_name' => (string) ($row['COLUMN_NAME'] ?? ''),
                        'is_unique' => ((int) ($row['NON_UNIQUE'] ?? 1)) === 0,
                    ],
                    $idx['rows'],
                ));

                $fk = $this->queryRaw(
                    'SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME, ORDINAL_POSITION FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION',
                    [$schemaName, $tableName],
                );
                $foreignKeys = RemoteDatabase::collectForeignKeys(array_map(
                    static fn (array $row): array => [
                        'constraint_name' => (string) ($row['CONSTRAINT_NAME'] ?? ''),
                        'column_name' => (string) ($row['COLUMN_NAME'] ?? ''),
                        'foreign_schema' => (string) ($row['REFERENCED_TABLE_SCHEMA'] ?? ''),
                        'foreign_table' => (string) ($row['REFERENCED_TABLE_NAME'] ?? ''),
                        'foreign_column' => (string) ($row['REFERENCED_COLUMN_NAME'] ?? ''),
                    ],
                    $fk['rows'],
                ));

                return [
                    'schema' => $schemaName,
                    'name' => $tableName,
                    'columns' => $columns,
                    'indexes' => $indexes,
                    'foreignKeys' => $foreignKeys,
                ];
            }

            public function runQuery(string $sql, array $params = [], array $opts = []): array
            {
                $this->ensureConnected();
                if ($this->readonly && RemoteDatabase::isMutating($sql)) {
                    throw new RemoteDbError(
                        'readonly-violation',
                        'RemoteDb opened in readonly mode rejected a mutating statement',
                    );
                }

                $maxRows = $opts['maxRows'] ?? RemoteDatabase::DEFAULT_MAX_ROWS;
                $start = hrtime(true);

                try {
                    $raw = $this->queryRaw($sql, $params);
                    $allRows = $raw['rows'];
                    $truncated = count($allRows) > $maxRows;
                    $rows = $truncated ? array_slice($allRows, 0, $maxRows) : $allRows;
                    $columns = [];
                    foreach ($raw['fields'] as $field) {
                        $col = ['name' => (string) ($field['name'] ?? '')];
                        if (isset($field['columnType'])) {
                            $col['dataType'] = (string) $field['columnType'];
                        }
                        $columns[] = $col;
                    }
                    $result = [
                        'columns' => $columns,
                        'rows' => $rows,
                        'rowCount' => $raw['isOk'] ? $raw['affectedRows'] : count($rows),
                        'executionTimeMs' => (int) round((hrtime(true) - $start) / 1_000_000),
                    ];
                    if ($truncated) {
                        $result['truncated'] = true;
                    }

                    return $result;
                } catch (RemoteDbError $e) {
                    throw $e;
                } catch (Throwable $e) {
                    $code = preg_match('/timeout/i', $e->getMessage()) === 1 ? 'timeout' : 'query-failed';
                    throw new RemoteDbError($code, 'MySQL query failed: '.$e->getMessage(), $e);
                }
            }

            public function disconnect(): void
            {
                if (! $this->connected) {
                    return;
                }
                $this->connected = false;
                if ($this->pool !== null && method_exists($this->pool, 'end')) {
                    try {
                        $this->pool->end();
                    } catch (Throwable) {
                    }
                }
                $this->pool = null;
            }

            /**
             * @param  list<mixed>  $params
             * @return array{rows:list<array<string,mixed>>,fields:list<array<string,mixed>>,affectedRows:int,isOk:bool}
             */
            private function queryRaw(string $sql, array $params = []): array
            {
                if ($this->pool instanceof PDO) {
                    $stmt = $this->pool->prepare($sql);
                    $stmt->execute($params);
                    $colCount = $stmt->columnCount();
                    if ($colCount > 0) {
                        /** @var list<array<string,mixed>> $rows */
                        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
                        $fields = [];
                        for ($i = 0; $i < $colCount; $i++) {
                            $meta = $stmt->getColumnMeta($i);
                            $field = ['name' => is_array($meta) ? $meta['name'] : "col_{$i}"];
                            if (is_array($meta) && isset($meta['native_type'])) {
                                $field['columnType'] = $meta['native_type'];
                            }
                            $fields[] = $field;
                        }

                        return ['rows' => $rows, 'fields' => $fields, 'affectedRows' => count($rows), 'isOk' => false];
                    }

                    return ['rows' => [], 'fields' => [], 'affectedRows' => $stmt->rowCount(), 'isOk' => true];
                }
                if ($this->pool !== null && method_exists($this->pool, 'query')) {
                    /** @var array{0:mixed,1?:list<array<string,mixed>>} $tuple */
                    $tuple = $this->pool->query($sql, $params);
                    $rowsOrPacket = $tuple[0] ?? [];
                    $fields = is_array($tuple[1] ?? null) ? $tuple[1] : [];
                    if (is_array($rowsOrPacket) && array_is_list($rowsOrPacket)) {
                        /** @var list<array<string,mixed>> $rowsOrPacket */
                        return ['rows' => $rowsOrPacket, 'fields' => $fields, 'affectedRows' => count($rowsOrPacket), 'isOk' => false];
                    }
                    $affected = is_array($rowsOrPacket) && isset($rowsOrPacket['affectedRows']) && is_int($rowsOrPacket['affectedRows'])
                        ? $rowsOrPacket['affectedRows']
                        : 0;

                    return ['rows' => [], 'fields' => $fields, 'affectedRows' => $affected, 'isOk' => true];
                }

                throw new RemoteDbError('not-connected', 'RemoteDb has been disconnected');
            }

            private function ensureConnected(): void
            {
                if (! $this->connected) {
                    throw new RemoteDbError('not-connected', 'RemoteDb has been disconnected');
                }
            }
        };
    }

    private static function openPdoFromUrl(string $url, string $pdoDriver): PDO
    {
        $parsed = self::parseServerUrl($url);
        if ($parsed === null) {
            throw new RemoteDbError('invalid-config', 'Invalid database URL');
        }
        $host = preg_replace('/^\[|\]$/', '', $parsed['hostname']) ?? $parsed['hostname'];
        $db = ltrim(rawurldecode($parsed['pathname']), '/');
        $dsn = "{$pdoDriver}:host={$host}";
        if ($parsed['port'] !== '') {
            $dsn .= ";port={$parsed['port']}";
        }
        if ($db !== '') {
            $dsn .= ";dbname={$db}";
        }
        foreach ($parsed['queryParams'] as [$k, $v]) {
            if ($pdoDriver === 'pgsql' && $k === 'sslmode') {
                $dsn .= ";sslmode={$v}";
            }
        }
        $user = rawurldecode($parsed['username']);
        $pass = rawurldecode($parsed['password']);

        try {
            return new PDO($dsn, $user, $pass, [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            ]);
        } catch (PDOException $e) {
            throw new RemoteDbError('connection-failed', $e->getMessage(), $e);
        }
    }

    /**
     * @return array{setting:?array{0:string,1:string},ssl:?array{rejectUnauthorized:bool,serverName:string}}
     */
    private static function keptSetting(string $key, string $value, string $engine, string $host): array
    {
        if ($engine === 'postgresql' && $key === 'sslmode' && isset(self::PG_TLS[$value])) {
            if ($value === 'verify-full') {
                return [
                    'setting' => null,
                    'ssl' => ['rejectUnauthorized' => true, 'serverName' => $host],
                ];
            }

            return ['setting' => [$key, $value], 'ssl' => null];
        }
        if ($engine === 'mysql' && $key === 'ssl' && ($value === 'true' || $value === 'false' || self::isJsonObject($value))) {
            return ['setting' => [$key, $value], 'ssl' => null];
        }

        return ['setting' => null, 'ssl' => null];
    }

    private static function isJsonObject(string $value): bool
    {
        if (! str_starts_with($value, '{')) {
            return false;
        }
        $decoded = json_decode($value, true);

        return is_array($decoded) && ($decoded === [] || ! array_is_list($decoded));
    }

    /**
     * @param  (callable(string):list<array{address:string,family:int}>)|null  $resolveName
     * @return array{address:string,family:int}
     */
    private static function publicAddress(string $host, ?callable $resolveName): array
    {
        $bare = preg_replace('/^\[|\]$/', '', $host) ?? $host;
        if (filter_var($bare, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false) {
            $addresses = [['address' => $bare, 'family' => 4]];
        } elseif (filter_var($bare, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false) {
            $addresses = [['address' => $bare, 'family' => 6]];
        } else {
            try {
                if ($resolveName !== null) {
                    $addresses = $resolveName($host);
                } else {
                    $addresses = self::defaultResolveAll($host);
                }
            } catch (Throwable $e) {
                throw new RemoteDbError('connection-failed', "Could not resolve {$host}: ".$e->getMessage(), $e);
            }
        }

        if ($addresses === [] || ! PublicIp::isDialable($addresses)) {
            throw new RemoteDbError(
                'refused-target',
                'This database is at a private, loopback or link-local address, so it was not connected. Pass `allowPrivateNetworks: true` to connectRemote to reach databases inside your own network.',
            );
        }

        return $addresses[0];
    }

    /** @return list<array{address:string,family:int}> */
    private static function defaultResolveAll(string $hostname): array
    {
        $addrs = [];
        $records = @dns_get_record($hostname, DNS_A | DNS_AAAA);
        if (is_array($records)) {
            foreach ($records as $record) {
                if (isset($record['ip']) && is_string($record['ip'])) {
                    $addrs[] = ['address' => $record['ip'], 'family' => 4];
                } elseif (isset($record['ipv6']) && is_string($record['ipv6'])) {
                    $addrs[] = ['address' => $record['ipv6'], 'family' => 6];
                }
            }
        }
        if ($addrs === []) {
            $ips = @gethostbynamel($hostname);
            if (is_array($ips)) {
                foreach ($ips as $ip) {
                    $addrs[] = ['address' => $ip, 'family' => 4];
                }
            }
        }
        if ($addrs === []) {
            throw new RemoteDbError('connection-failed', "Could not resolve {$hostname}: ENOTFOUND");
        }

        return $addrs;
    }

    /**
     * @return array{protocol:string,username:string,password:string,hostname:string,port:string,pathname:string,queryParams:list<array{0:string,1:string}>}|null
     */
    private static function parseServerUrl(string $url): ?array
    {
        $trimmed = trim($url);
        if ($trimmed === '' || preg_match('/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/s', $trimmed, $m) !== 1) {
            return null;
        }
        $protocol = strtolower($m[1]).':';
        $rest = $m[2];

        // Split fragment
        $hashPos = strpos($rest, '#');
        if ($hashPos !== false) {
            $rest = substr($rest, 0, $hashPos);
        }

        // Split query
        $rawQuery = '';
        $qPos = strpos($rest, '?');
        if ($qPos !== false) {
            $rawQuery = substr($rest, $qPos + 1);
            $rest = substr($rest, 0, $qPos);
        }

        // Split authority and pathname
        $slashPos = strpos($rest, '/');
        if ($slashPos !== false) {
            $authority = substr($rest, 0, $slashPos);
            $pathname = substr($rest, $slashPos);
        } else {
            $authority = $rest;
            $pathname = '';
        }

        $username = '';
        $password = '';
        $hostPort = $authority;
        $atPos = strrpos($authority, '@');
        if ($atPos !== false) {
            $userinfo = substr($authority, 0, $atPos);
            $hostPort = substr($authority, $atPos + 1);
            $colonPos = strpos($userinfo, ':');
            if ($colonPos !== false) {
                $username = substr($userinfo, 0, $colonPos);
                $password = substr($userinfo, $colonPos + 1);
            } else {
                $username = $userinfo;
            }
        }

        $hostname = '';
        $port = '';
        if (str_starts_with($hostPort, '[')) {
            $close = strpos($hostPort, ']');
            if ($close === false) {
                return null;
            }
            $hostname = substr($hostPort, 0, $close + 1);
            $after = substr($hostPort, $close + 1);
            if ($after !== '') {
                if (! str_starts_with($after, ':')) {
                    return null;
                }
                $port = substr($after, 1);
                if ($port !== '' && (! ctype_digit($port) || (int) $port > 65535)) {
                    return null;
                }
            }
        } else {
            $colonPos = strrpos($hostPort, ':');
            if ($colonPos !== false) {
                $hostname = substr($hostPort, 0, $colonPos);
                $port = substr($hostPort, $colonPos + 1);
                if ($port !== '' && (! ctype_digit($port) || (int) $port > 65535)) {
                    return null;
                }
            } else {
                $hostname = $hostPort;
            }
        }

        $queryParams = [];
        if ($rawQuery !== '') {
            foreach (explode('&', $rawQuery) as $pair) {
                if ($pair === '') {
                    continue;
                }
                $eq = strpos($pair, '=');
                if ($eq === false) {
                    $queryParams[] = [urldecode($pair), ''];
                } else {
                    $queryParams[] = [urldecode(substr($pair, 0, $eq)), urldecode(substr($pair, $eq + 1))];
                }
            }
        }

        return [
            'protocol' => $protocol,
            'username' => $username,
            'password' => $password,
            'hostname' => strtolower($hostname),
            'port' => $port,
            'pathname' => $pathname,
            'queryParams' => $queryParams,
        ];
    }

    private static function encodeSearchParam(string $value): string
    {
        return urlencode($value);
    }

    private static function stripLeadingCommentsAndWhitespace(string $sql): string
    {
        $len = strlen($sql);
        $i = 0;
        while ($i < $len) {
            $ch = $sql[$i];
            if ($ch === ' ' || $ch === "\t" || $ch === "\n" || $ch === "\r") {
                $i++;

                continue;
            }
            if ($ch === '-' && $i + 1 < $len && $sql[$i + 1] === '-') {
                $newline = strpos($sql, "\n", $i + 2);
                if ($newline === false) {
                    return '';
                }
                $i = $newline + 1;

                continue;
            }
            if ($ch === '/' && $i + 1 < $len && $sql[$i + 1] === '*') {
                $end = strpos($sql, '*/', $i + 2);
                if ($end === false) {
                    return '';
                }
                $i = $end + 2;

                continue;
            }
            break;
        }

        return substr($sql, $i);
    }

    private static function resolvePath(string $path): string
    {
        if (str_starts_with($path, '/')) {
            return self::normalizeDotSegments($path);
        }
        $cwd = getcwd();
        $base = is_string($cwd) ? $cwd : '/';

        return self::normalizeDotSegments($base.'/'.$path);
    }

    private static function normalizeDotSegments(string $path): string
    {
        $parts = explode('/', $path);
        $stack = [];
        foreach ($parts as $part) {
            if ($part === '' || $part === '.') {
                continue;
            }
            if ($part === '..') {
                array_pop($stack);

                continue;
            }
            $stack[] = $part;
        }

        return '/'.implode('/', $stack);
    }

    private static function realPathRecursive(string $file): string
    {
        $real = @realpath($file);
        if (is_string($real)) {
            return $real;
        }
        $parent = dirname($file);
        if ($parent === $file) {
            return $file;
        }

        return rtrim(self::realPathRecursive($parent), '/').'/'.basename($file);
    }
}
