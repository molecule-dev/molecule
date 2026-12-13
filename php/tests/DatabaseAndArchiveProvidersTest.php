<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Core\ConfigurationError;
use Molecule\Providers\D1Archive;
use Molecule\Providers\D1Store;
use Molecule\Providers\DuckdbArchive;
use Molecule\Providers\DuckdbStore;
use Molecule\Providers\MotherduckArchive;
use Molecule\Providers\MotherduckStore;
use Molecule\Providers\ObjectStorageProjectArchive;
use Molecule\Providers\PgliteArchive;
use Molecule\Providers\PgliteStore;
use Molecule\Providers\UnsupportedSqlFeatureError;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class DatabaseAndArchiveProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/database-archive-providers.mjs', $kind]);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    private static function silentBonds(): Bonds
    {
        $bonds = new Bonds;
        $bonds->bond('logger', new class implements LogWriter
        {
            public function trace(mixed ...$args): void {}

            public function debug(mixed ...$args): void {}

            public function info(mixed ...$args): void {}

            public function warn(mixed ...$args): void {}

            public function error(mixed ...$args): void {}
        });

        return $bonds;
    }

    private static function rmDir(string $dir): void
    {
        if (! is_dir($dir)) {
            return;
        }
        foreach (scandir($dir) ?: [] as $entry) {
            if ($entry === '.' || $entry === '..') {
                continue;
            }
            $full = $dir.'/'.$entry;
            if (is_dir($full) && ! is_link($full)) {
                self::rmDir($full);
            } else {
                @unlink($full);
            }
        }
        @rmdir($dir);
    }

    public function test_database_d1(): void
    {
        $ref = $this->reference('database-d1');
        $executed = [];
        $fakeDb = new class($executed)
        {
            /** @param list<array{sql:string,values:list<mixed>}> $executed */
            public function __construct(private array &$executed) {}

            public function prepare(string $sql): object
            {
                $exec = &$this->executed;

                return new class($sql, $exec)
                {
                    /** @param list<array{sql:string,values:list<mixed>}> $executed */
                    public function __construct(private string $sql, private array &$executed) {}

                    public function bind(mixed ...$values): object
                    {
                        $sql = $this->sql;
                        $exec = &$this->executed;

                        return new class($sql, array_values($values), $exec)
                        {
                            /**
                             * @param  list<mixed>  $values
                             * @param  list<array{sql:string,values:list<mixed>}>  $executed
                             */
                            public function __construct(private string $sql, private array $values, private array &$executed) {}

                            /** @return array{results:list<array<string,mixed>>,meta?:array{changes:int}} */
                            public function all(): array
                            {
                                $this->executed[] = ['sql' => $this->sql, 'values' => $this->values];
                                if (str_contains($this->sql, 'FAIL_ME')) {
                                    throw new RuntimeException('syntax boom');
                                }
                                if (str_contains($this->sql, 'pragma_table_info')) {
                                    return ['results' => [['type' => 'TEXT', 'pk' => 1]]];
                                }
                                if (str_contains($this->sql, 'COUNT(*)')) {
                                    return ['results' => [['count' => 2]]];
                                }
                                if (str_starts_with($this->sql, 'DELETE')) {
                                    return ['results' => [], 'meta' => ['changes' => 1]];
                                }

                                return ['results' => [['id' => 'r1', 'name' => 'Alice']], 'meta' => ['changes' => 1]];
                            }
                        };
                    }
                };
            }
        };

        $store = new D1Store(['database' => $fakeDb]);
        $rawRes = $store->query('SELECT * FROM items WHERE b = $2 AND a = $1', ['first', true]);
        $found = $store->findMany('items', [
            'where' => [
                ['field' => 'status', 'operator' => 'in', 'value' => ['open', 'closed']],
                ['field' => 'title', 'operator' => 'ilike', 'value' => '50%_off'],
                ['field' => 'deleted_at', 'operator' => 'is_null'],
            ],
            'select' => ['id', 'name'],
            'orderBy' => [['field' => 'name', 'direction' => 'desc']],
            'limit' => 20,
            'offset' => 5,
        ]);
        $created = $store->create('items', ['id' => 'r1', 'name' => 'Alice', 'meta' => ['a' => 1]]);
        $updated = $store->updateById('items', 'r1', ['name' => 'Bob']);
        $deleted = $store->deleteById('items', 'r1');
        $cnt = $store->count('items', [['field' => 'status', 'operator' => 'in', 'value' => []]]);

        $ctxErr = '';
        try {
            $store->query('SELECT FAIL_ME');
        } catch (RuntimeException $e) {
            $ctxErr = $e->getMessage();
        }

        self::assertSame($ref['caps'], D1Store::SQL_CAPABILITIES);
        self::assertSame($ref['hasTransaction'], in_array('transaction', get_class_methods($store), true));
        self::assertSame($ref['rawRes'], $rawRes);
        self::assertSame($ref['found'], $found);
        self::assertSame($ref['created'], $created);
        self::assertSame($ref['updated'], $updated);
        self::assertSame($ref['deleted'], $deleted);
        self::assertSame($ref['cnt'], $cnt);
        self::assertSame($ref['ctxErr'], $ctxErr);
        self::assertSame($ref['executed'], $executed);
    }

    public function test_database_duckdb(): void
    {
        $ref = $this->reference('database-duckdb');
        $ddlInput = implode("\n", [
            "CREATE TABLE items (id UUID PRIMARY KEY, meta JSONB, note TEXT DEFAULT 'jsonb');",
            'CREATE INDEX idx_items_meta ON items USING gin (meta) WHERE meta IS NOT NULL;',
            'CREATE UNIQUE INDEX idx_items_slug ON items (slug, tenant_id) WHERE deleted_at IS NULL;',
        ]);
        $translated = DuckdbStore::translateDdlToDuckdb($ddlInput);

        $fkErr = null;
        try {
            DuckdbStore::translateDdlToDuckdb(
                'CREATE TABLE child (pid UUID REFERENCES parent(id) ON DELETE CASCADE);',
                ['source' => '0002_child.sql'],
            );
        } catch (UnsupportedSqlFeatureError $e) {
            $fkErr = ['feature' => $e->feature, 'detail' => $e->detail, 'source' => $e->source, 'message' => $e->getMessage()];
        }

        $executed = [];
        $store = new DuckdbStore([
            'executor' => static function (string $sql, array $values) use (&$executed): array {
                $executed[] = ['sql' => $sql, 'values' => $values];
                if (str_contains($sql, 'information_schema.columns')) {
                    return ['rows' => [['column_name' => 'meta']], 'rowCount' => 1];
                }
                if (str_contains($sql, 'COUNT(*)')) {
                    return ['rows' => [['count' => 3]], 'rowCount' => 1];
                }

                return ['rows' => [['id' => 'd1', 'meta' => '{"k":1}']], 'rowCount' => 1];
            },
        ]);

        $found = $store->findMany('items', [
            'where' => [
                ['field' => 'name', 'operator' => 'ilike', 'value' => 'foo_bar'],
                ['field' => 'tag', 'operator' => 'not_in', 'value' => []],
            ],
            'orderBy' => [['field' => 'id', 'direction' => 'asc']],
            'limit' => 10,
        ]);
        $created = $store->create('items', ['id' => 'd1', 'name' => 'X']);
        $cnt = $store->count('items');

        self::assertSame($ref['caps'], DuckdbStore::SQL_CAPABILITIES);
        self::assertSame($ref['translated'], $translated);
        self::assertSame($ref['fkErr'], $fkErr);
        self::assertSame($ref['idempTrue'], DuckdbStore::isIdempotencyError(new RuntimeException('Catalog Error: Table with name "items" already exists!')));
        self::assertSame($ref['idempFalse'], DuckdbStore::isIdempotencyError(new RuntimeException('Binder Error: column not found')));
        self::assertSame($ref['found'], $found);
        self::assertSame($ref['created'], $created);
        self::assertSame($ref['cnt'], $cnt);
        self::assertSame($ref['executed'], $executed);
    }

    public function test_database_motherduck(): void
    {
        $ref = $this->reference('database-motherduck');
        $prevTok = getenv('MOTHERDUCK_TOKEN');
        $prevLower = getenv('motherduck_token');
        $prevDb = getenv('MOTHERDUCK_DATABASE');
        putenv('MOTHERDUCK_TOKEN');
        putenv('motherduck_token');
        putenv('MOTHERDUCK_DATABASE');
        unset($_ENV['MOTHERDUCK_TOKEN'], $_ENV['motherduck_token'], $_ENV['MOTHERDUCK_DATABASE']);

        try {
            $missingTokErr = '';
            try {
                (new MotherduckStore)->query('SELECT 1');
            } catch (ConfigurationError $e) {
                $missingTokErr = $e->getMessage();
            }

            $executed = [];
            $store = new MotherduckStore([
                'token' => 'tok_abc',
                'executor' => static function (string $sql, array $values) use (&$executed): array {
                    $executed[] = ['sql' => $sql, 'values' => $values];
                    if (str_contains($sql, 'information_schema.columns')) {
                        return ['rows' => [], 'rowCount' => 0];
                    }

                    return ['rows' => [['id' => 'm1', 'title' => 'MD']], 'rowCount' => 1];
                },
            ]);
            $row = $store->findById('notes', 'm1');

            self::assertSame($ref['caps'], MotherduckStore::SQL_CAPABILITIES);
            self::assertSame($ref['connDefault'], MotherduckStore::chooseConnectionString());
            self::assertSame($ref['connExplicit'], MotherduckStore::chooseConnectionString(['connectionString' => 'md:analytics']));
            self::assertSame($ref['tokExplicit'], MotherduckStore::resolveToken(['token' => 'tok_abc']));
            self::assertSame($ref['tokMissing'], MotherduckStore::resolveToken());
            self::assertSame($ref['missingTokStartsWith'], str_starts_with($missingTokErr, 'MOTHERDUCK_TOKEN is not set'));
            self::assertSame($ref['row'], $row);
            self::assertSame($ref['executed'], $executed);
        } finally {
            if ($prevTok !== false) {
                putenv("MOTHERDUCK_TOKEN={$prevTok}");
            }
            if ($prevLower !== false) {
                putenv("motherduck_token={$prevLower}");
            }
            if ($prevDb !== false) {
                putenv("MOTHERDUCK_DATABASE={$prevDb}");
            }
        }
    }

    public function test_database_pglite(): void
    {
        $ref = $this->reference('database-pglite');
        $executed = [];
        $store = new PgliteStore([
            'dataDir' => 'memory://',
            'executor' => static function (string $sql, array $values) use (&$executed): array {
                $executed[] = ['sql' => $sql, 'values' => $values];
                if (str_contains($sql, "column_name = 'id'")) {
                    return ['rows' => [['?column?' => 1]], 'rowCount' => 1];
                }
                if (str_contains($sql, "data_type IN ('json', 'jsonb')")) {
                    return ['rows' => [['column_name' => 'payload']], 'rowCount' => 1];
                }
                if (($values[0] ?? null) === 'not-a-uuid') {
                    throw new class('invalid input syntax for type uuid: "not-a-uuid"') extends RuntimeException
                    {
                        public string $sqlState = '22P02';
                    };
                }

                return ['rows' => [['id' => 'p1', 'payload' => ['a' => 1]]], 'rowCount' => 1];
            },
        ]);

        $created = $store->create('docs', ['id' => 'p1', 'payload' => ['a' => 1]]);
        $found = $store->findMany('docs', [
            'where' => [
                ['field' => 'tag', 'operator' => 'in', 'value' => ['a', 'b']],
                ['field' => 'title', 'operator' => 'ilike', 'value' => '100%'],
            ],
            'orderBy' => [['field' => 'id', 'direction' => 'desc']],
            'limit' => 5,
            'offset' => 2,
        ]);
        $badUuid = $store->findById('docs', 'not-a-uuid');

        self::assertSame($ref['caps'], PgliteStore::SQL_CAPABILITIES);
        self::assertSame($ref['dataDirExplicit'], PgliteStore::chooseDataDir(['dataDir' => 'memory://']));
        self::assertSame($ref['idempCode'], PgliteStore::isIdempotencyError(['code' => '42P07', 'message' => 'relation exists']));
        self::assertSame($ref['idempPk'], PgliteStore::isIdempotencyError(['code' => '42P16', 'message' => 'multiple primary keys for table "t" are not allowed']));
        self::assertSame($ref['idempOther42P16'], PgliteStore::isIdempotencyError(['code' => '42P16', 'message' => 'cannot drop column']));
        self::assertSame($ref['created'], $created);
        self::assertSame($ref['found'], $found);
        self::assertSame($ref['badUuid'], $badUuid);
        self::assertSame($ref['executed'], $executed);
    }

    public function test_project_archive_object_storage(): void
    {
        $ref = $this->reference('project-archive-object-storage');
        $uploads = new class
        {
            /** @var array<string,string> */
            public array $bucket = [];

            private int $seq = 1;

            /**
             * @param  resource  $stream
             * @param  array<string,mixed>  $info
             * @return array{id:string}
             */
            public function upload(string $field, $stream, array $info): array
            {
                $id = 'obj_'.$this->seq++;
                $this->bucket[$id] = (string) stream_get_contents($stream);

                return ['id' => $id];
            }

            /** @return resource|null */
            public function getFile(string $id)
            {
                if (! isset($this->bucket[$id])) {
                    return null;
                }
                $s = fopen('php://temp', 'r+b');
                if ($s === false) {
                    return null;
                }
                fwrite($s, $this->bucket[$id]);
                rewind($s);

                return $s;
            }

            public function deleteFile(string $id): void
            {
                unset($this->bucket[$id]);
            }
        };

        $archiver = new ObjectStorageProjectArchive(['uploads' => $uploads], self::silentBonds());

        // Cross-runtime compatibility: restore and status the exact .tar.gz Node built!
        $nodeTarGz = base64_decode((string) $ref['rawTarGzBase64'], true);
        self::assertIsString($nodeTarGz);
        $uploads->bucket['from_node'] = $nodeTarGz;
        $statusFromNode = $archiver->status('from_node');
        $restoredFromNode = $archiver->restore(['projectId' => 'proj-dest', 'storageId' => 'from_node']);
        self::assertNotNull($statusFromNode);
        self::assertSame($ref['status']['manifest'], $statusFromNode['manifest']);
        self::assertSame($ref['restoredParts'], $restoredFromNode['parts']);

        // Native PHP archive -> status -> restore -> remove
        $archived = $archiver->archive([
            'projectId' => 'proj-42',
            'parts' => [
                ['path' => 'src/index.ts', 'content' => "export const x = 1\n", 'mode' => 0o644, 'kind' => 'source', 'meta' => ['lang' => 'ts']],
                ['path' => 'bin/run.sh', 'content' => "#!/bin/sh\necho hi\n", 'mode' => 0o4755, 'kind' => 'script'],
            ],
            'metadata' => ['env' => 'prod', 'branch' => 'main'],
            'requiredPaths' => ['src/index.ts'],
        ]);
        $st = $archiver->status((string) $archived['storageId']);
        $restored = $archiver->restore(['projectId' => 'proj-dest', 'storageId' => $archived['storageId']]);
        $archiver->remove((string) $archived['storageId']);
        $afterRemove = $archiver->status((string) $archived['storageId']);

        $emptyErr = '';
        try {
            $archiver->archive(['projectId' => 'p', 'parts' => []]);
        } catch (RuntimeException $e) {
            $emptyErr = $e->getMessage();
        }
        $traversalErr = '';
        try {
            $archiver->archive(['projectId' => 'p', 'parts' => [['path' => '../secret', 'content' => 'x']]]);
        } catch (RuntimeException $e) {
            $traversalErr = $e->getMessage();
        }

        self::assertTrue($archived['verified']);
        self::assertSame($ref['archived']['verification'], $archived['verification']);
        self::assertSame($ref['archived']['orphanCleanup'], $archived['orphanCleanup']);
        self::assertSame($ref['archived']['manifest']['entries'], $archived['manifest']['entries']);
        self::assertSame($ref['archived']['manifest']['parts']['count'], $archived['manifest']['parts']['count']);
        self::assertSame($ref['archived']['manifest']['parts']['bytes'], $archived['manifest']['parts']['bytes']);
        self::assertNotNull($st);
        self::assertSame($ref['restoredParts'], $restored['parts']);
        self::assertSame($ref['afterRemove'], $afterRemove);
        self::assertSame($ref['emptyErr'], $emptyErr);
        self::assertSame($ref['traversalErr'], $traversalErr);
    }

    public function test_project_archive_external_state_d1(): void
    {
        $ref = $this->reference('project-archive-external-state-d1');
        $dir = sys_get_temp_dir().'/d1-ext-php-'.bin2hex(random_bytes(6));
        mkdir($dir, 0755, true);
        try {
            $fakeWrangler = $dir.'/fake-wrangler.sh';
            $logFile = $dir.'/calls.log';
            file_put_contents($fakeWrangler, "#!/bin/sh\necho \"\$@\" >> \"{$logFile}\"\nprev=\"\"\nfor arg in \"\$@\"; do\n  if [ \"\$prev\" = \"--output\" ]; then\n    printf \"CREATE TABLE t(id INT);\\nINSERT INTO t VALUES(1);\\n\" > \"\$arg\"\n  fi\n  prev=\"\$arg\"\ndone\n");
            chmod($fakeWrangler, 0755);

            $p = new D1Archive([
                'databaseNames' => static fn (): array => ['app-db'],
                'wranglerPath' => $fakeWrangler,
                'wranglerArgs' => ['--config', 'wrangler.toml'],
            ]);
            $cap = $p->capture(['projectId' => 'proj-1', 'workDir' => $dir]);
            $partFile = $dir.'/restored.sql';
            file_put_contents($partFile, (string) $cap['parts'][0]['content']);
            $p->restore([
                'projectId' => 'proj-1',
                'records' => $cap['records'],
                'partPath' => static fn (): string => $partFile,
            ]);

            $badNameErr = '';
            try {
                (new D1Archive(static fn (): array => ['-bad']))->capture(['projectId' => 'proj-1', 'workDir' => $dir]);
            } catch (RuntimeException $e) {
                $badNameErr = $e->getMessage();
            }

            $calls = explode("\n", trim((string) file_get_contents($logFile)));
            self::assertSame($ref['kind'], $p->kind);
            self::assertSame($ref['parts'], $cap['parts']);
            self::assertSame($ref['records'], $cap['records']);
            self::assertSame($ref['exportArgsPrefix'], explode(' --output ', $calls[0])[0]);
            self::assertSame($ref['executeArgsPrefix'], explode(' --file ', $calls[1])[0]);
            self::assertSame($ref['badNameErr'], $badNameErr);
        } finally {
            self::rmDir($dir);
        }
    }

    public function test_project_archive_external_state_duckdb(): void
    {
        $ref = $this->reference('project-archive-external-state-duckdb');
        $dir = sys_get_temp_dir().'/duckdb-ext-php-'.bin2hex(random_bytes(6));
        mkdir($dir, 0755, true);
        try {
            $dbPath = $dir.'/app.duckdb';
            $walPath = $dbPath.'.wal';
            file_put_contents($dbPath, 'DUCKDB-MAIN-BYTES');
            file_put_contents($walPath, 'DUCKDB-WAL-BYTES');

            $p = new DuckdbArchive(static fn (): array => [$dbPath]);
            $cap = $p->capture(['projectId' => 'proj-2', 'workDir' => $dir]);

            $restoreDb = $dir.'/restored/app.duckdb';
            $partMap = [];
            foreach ($cap['parts'] as $i => $pt) {
                $f = $dir."/part-{$i}";
                file_put_contents($f, (string) $pt['content']);
                $partMap[(string) $pt['path']] = $f;
            }
            $pRestore = new DuckdbArchive(static fn (): array => [$restoreDb]);
            $pRestore->restore([
                'projectId' => 'proj-2',
                'records' => array_map(
                    static fn (array $r): array => array_merge($r, ['id' => str_ends_with($r['id'], '.wal') ? $restoreDb.'.wal' : $restoreDb]),
                    $cap['records'],
                ),
                'partPath' => static fn (string $rel): string => $partMap[$rel],
            ]);

            $missingErr = '';
            try {
                (new DuckdbArchive(static fn (): array => ['/nonexistent/app.duckdb']))->capture(['projectId' => 'proj-2', 'workDir' => $dir]);
            } catch (RuntimeException $e) {
                $missingErr = $e->getMessage();
            }

            self::assertSame($ref['kind'], $p->kind);
            self::assertSame($ref['partCount'], count($cap['parts']));
            self::assertSame($ref['partEnds'], array_map(static fn (array $pt): string => str_ends_with((string) $pt['path'], '.wal') ? 'wal' : 'main', $cap['parts']));
            self::assertSame($ref['restoredMain'], file_get_contents($restoreDb));
            self::assertSame($ref['restoredWal'], file_get_contents($restoreDb.'.wal'));
            self::assertSame($ref['missingErr'], $missingErr);
        } finally {
            self::rmDir($dir);
        }
    }

    public function test_project_archive_external_state_motherduck(): void
    {
        $ref = $this->reference('project-archive-external-state-motherduck');
        $prevTok = getenv('MOTHERDUCK_TOKEN');
        putenv('MOTHERDUCK_TOKEN');
        unset($_ENV['MOTHERDUCK_TOKEN']);

        try {
            $pEmpty = new MotherduckArchive(['databases' => static fn (): array => [], 'token' => 'tok_1']);
            $emptyCap = $pEmpty->capture(['projectId' => 'p1', 'workDir' => sys_get_temp_dir()]);

            $noTokErr = '';
            try {
                (new MotherduckArchive(static fn (): array => ['my_db']))->capture(['projectId' => 'p1', 'workDir' => sys_get_temp_dir()]);
            } catch (RuntimeException $e) {
                $noTokErr = $e->getMessage();
            }

            $dupErr = '';
            try {
                (new MotherduckArchive(['databases' => static fn (): array => ['md:my_db', 'my_db'], 'token' => 'tok_1']))->capture(['projectId' => 'p1', 'workDir' => sys_get_temp_dir()]);
            } catch (RuntimeException $e) {
                $dupErr = $e->getMessage();
            }

            $badRestoreErr = '';
            try {
                (new MotherduckArchive(['databases' => static fn (): array => ['db_a'], 'token' => 'tok_1']))->restore([
                    'projectId' => 'p1',
                    'records' => [['kind' => 'motherduck', 'id' => 'db_b:schema.sql', 'part' => 'database/motherduck/db_b/schema.sql', 'detail' => ['database' => 'db_b']]],
                    'partPath' => static fn (string $p): string => $p,
                ]);
            } catch (RuntimeException $e) {
                $badRestoreErr = $e->getMessage();
            }

            // Also verify capture + restore round-trip with injected runner.
            $dir = sys_get_temp_dir().'/md-ext-php-'.bin2hex(random_bytes(6));
            mkdir($dir, 0755, true);
            $sqlSeen = [];
            try {
                $pRun = new MotherduckArchive([
                    'databases' => static fn (): array => ['md:analytics'],
                    'token' => 'tok_1',
                    'runner' => static function (string $db, string $tok, string $sql) use (&$sqlSeen): void {
                        $sqlSeen[] = [$db, $tok, $sql];
                        if (preg_match("/EXPORT DATABASE '([^']+)'/", $sql, $m) === 1) {
                            file_put_contents($m[1].'/schema.sql', 'CREATE TABLE t(a INT);');
                            file_put_contents($m[1].'/load.sql', "COPY t FROM 't.parquet';");
                        }
                    },
                ]);
                $cap = $pRun->capture(['projectId' => 'p1', 'workDir' => $dir]);
                $partFiles = [];
                foreach ($cap['parts'] as $i => $pt) {
                    $f = $dir."/md-{$i}.sql";
                    file_put_contents($f, (string) $pt['content']);
                    $partFiles[(string) $pt['path']] = $f;
                }
                $pRun->restore([
                    'projectId' => 'p1',
                    'records' => $cap['records'],
                    'partPath' => static fn (string $rel): string => $partFiles[$rel],
                ]);
            } finally {
                self::rmDir($dir);
            }

            self::assertSame($ref['kind'], $pEmpty->kind);
            self::assertSame($ref['emptyCap'], $emptyCap);
            self::assertSame($ref['noTokErr'], $noTokErr);
            self::assertSame($ref['dupErr'], $dupErr);
            self::assertSame($ref['badRestoreErr'], $badRestoreErr);
            self::assertCount(2, $sqlSeen);
            self::assertStringContainsString('IMPORT DATABASE', $sqlSeen[1][2]);
        } finally {
            if ($prevTok !== false) {
                putenv("MOTHERDUCK_TOKEN={$prevTok}");
            }
        }
    }

    public function test_project_archive_external_state_pglite(): void
    {
        $ref = $this->reference('project-archive-external-state-pglite');
        $dir = sys_get_temp_dir().'/pglite-ext-php-'.bin2hex(random_bytes(6));
        mkdir($dir.'/pgdata', 0755, true);
        file_put_contents($dir.'/pgdata/PG_VERSION', "17\n");
        try {
            $nodeDump = base64_decode((string) $ref['dumpB64'], true);
            self::assertIsString($nodeDump);
            /** @var array<string,string> $expectedTables */
            $expectedTables = json_decode((string) $ref['diskDetailTables'], true, flags: JSON_THROW_ON_ERROR);

            $p = new PgliteArchive([
                'dataDirs' => static fn (): array => [$dir.'/pgdata', 'memory://'],
                'dumpDataDir' => static fn (): array => [
                    'bytes' => $nodeDump,
                    'tables' => $expectedTables,
                    'postgresVersion' => '17.4',
                ],
                'countLoadedDump' => static fn (): array => $expectedTables,
            ]);
            $cap = $p->capture(['projectId' => 'proj-pg', 'workDir' => $dir]);
            $diskRec = $cap['records'][0];
            $memRec = $cap['records'][1];

            $restoreTarget = $dir.'/restored-pg';
            $partFile = $dir.'/dump.tar.gz';
            file_put_contents($partFile, (string) $cap['parts'][0]['content']);
            $loadedBytes = 0;
            $pRestore = new PgliteArchive([
                'dataDirs' => static fn (): array => [$restoreTarget, 'memory://'],
                'loadDataDir' => static function (string $target, string $tar) use ($expectedTables, &$loadedBytes): array {
                    $loadedBytes = strlen($tar);
                    mkdir($target, 0755, true);

                    return ['tables' => $expectedTables];
                },
            ]);
            $pRestore->restore([
                'projectId' => 'proj-pg',
                'records' => [
                    array_merge($diskRec, ['id' => $restoreTarget]),
                    $memRec,
                ],
                'partPath' => static fn (): string => $partFile,
            ]);

            $badSchemeErr = '';
            try {
                (new PgliteArchive(static fn (): array => ['idb://browser-db']))->capture(['projectId' => 'proj-pg', 'workDir' => $dir]);
            } catch (RuntimeException $e) {
                $badSchemeErr = $e->getMessage();
            }

            self::assertSame($ref['kind'], $p->kind);
            self::assertSame($ref['dumpFormat'], PgliteArchive::DUMP_FORMAT);
            self::assertSame($ref['shaCheck'], PgliteArchive::sha256Hex("\x01\x02\x03"));
            self::assertSame($ref['canonCounts'], PgliteArchive::canonicalCounts(['"public"."b"' => '2', '"public"."a"' => '1']));
            self::assertSame($ref['diskDetailFormat'], $diskRec['detail']['format']);
            self::assertSame($ref['diskDetailTables'], $diskRec['detail']['tables']);
            self::assertSame($ref['diskDetailBytes'], $diskRec['detail']['bytes']);
            self::assertSame($ref['diskDetailSha256'], $diskRec['detail']['sha256']);
            self::assertSame($ref['memRec'], $memRec);
            self::assertGreaterThan(0, $loadedBytes);
            self::assertSame($ref['badSchemeErr'], $badSchemeErr);
        } finally {
            self::rmDir($dir);
        }
    }
}
