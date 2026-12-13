<?php

declare(strict_types=1);

namespace Molecule\Tests;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Database\SQLiteConnection;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Providers\SqliteStore;
use Molecule\Realtime\RealtimeServer;
use Molecule\Utilities\FormulaEngine;
use Molecule\Utilities\FormulaSheet;
use Molecule\Utilities\GitWorkspace;
use Molecule\Utilities\InvalidJoinCodeError;
use Molecule\Utilities\Leaderboard;
use Molecule\Utilities\OpenApi;
use Molecule\Utilities\RealtimeRooms;
use Molecule\Utilities\RemoteDatabase;
use Molecule\Utilities\RemoteDbError;
use Molecule\Utilities\RoomCapacityExceededError;
use Molecule\Utilities\RoomNotFoundError;
use Molecule\Utilities\UnauthorizedRoomActionError;
use PDO;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;
use Throwable;

final class DataWorkflowUtilitiesTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/data-workflow-utilities.mjs', $kind]);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /**
     * @param  callable():mixed  $fn
     * @return array{code:?string,message:string}|null
     */
    private static function captureErr(callable $fn): ?array
    {
        try {
            $fn();

            return null;
        } catch (RemoteDbError $e) {
            return ['code' => $e->errorCode, 'message' => $e->getMessage()];
        } catch (Throwable $e) {
            return ['code' => null, 'message' => $e->getMessage()];
        }
    }

    private static function rmdirRecursive(string $dir): void
    {
        if (! file_exists($dir) && ! is_link($dir)) {
            return;
        }
        if (is_link($dir) || ! is_dir($dir)) {
            @unlink($dir);

            return;
        }
        $entries = @scandir($dir);
        if (is_array($entries)) {
            foreach ($entries as $entry) {
                if ($entry === '.' || $entry === '..') {
                    continue;
                }
                self::rmdirRecursive($dir.'/'.$entry);
            }
        }
        @rmdir($dir);
    }

    private static function normalizeValue(mixed $v): mixed
    {
        if ($v instanceof DateTimeInterface) {
            return DateTimeImmutable::createFromInterface($v)
                ->setTimezone(new DateTimeZone('UTC'))
                ->format('Y-m-d\TH:i:s.v\Z');
        }
        if (is_array($v)) {
            $out = [];
            foreach ($v as $k => $item) {
                $out[$k] = self::normalizeValue($item);
            }

            return $out;
        }

        return $v;
    }

    public function test_database_remote(): void
    {
        $ref = $this->reference('database-remote');

        $mutatingCases = array_map(RemoteDatabase::isMutating(...), [
            'SELECT 1',
            "  -- lead comment\n  SELECT * FROM users",
            '/* block */ WITH cte AS (SELECT 1) SELECT * FROM cte',
            'EXPLAIN SELECT 1',
            'PRAGMA table_info("users")',
            'INSERT INTO users VALUES (1)',
            '/* sneaky */ UPDATE users SET a = 1',
            "-- comment\nDELETE FROM users",
            'DROP TABLE users',
            'FOOBAR something',
            '   -- only comment',
        ]);

        $publicResolve = static fn (string $host): array => match ($host) {
            'db.public.test' => [['address' => '93.184.216.34', 'family' => 4]],
            'db6.public.test' => [['address' => '2606:2800:220:1:248:1893:25c8:1946', 'family' => 6]],
            default => [['address' => '127.0.0.1', 'family' => 4]],
        };

        $pgTarget = RemoteDatabase::serverTarget('postgresql://reader:secret@db.public.test:5432/analytics?sslmode=require', 'postgresql', ['resolve' => $publicResolve]);
        $pgVerifyFull = RemoteDatabase::serverTarget('postgres://u:p@db.public.test/app?sslmode=verify-full', 'postgresql', ['resolve' => $publicResolve]);
        $pgV6 = RemoteDatabase::serverTarget('postgresql://u:p@db6.public.test:5432/db', 'postgresql', ['resolve' => $publicResolve]);
        $mysqlTarget = RemoteDatabase::serverTarget('mysql://root:pw@db.public.test:3306/shop?ssl=true', 'mysql', ['resolve' => $publicResolve]);
        $mysqlPrivateAllowed = RemoteDatabase::serverTarget('mariadb://root:pw@127.0.0.1:3306/shop?ssl={"rejectUnauthorized":true}', 'mysql', ['allowPrivateNetworks' => true]);

        $targetErrors = [
            'badUrl' => self::captureErr(static fn () => RemoteDatabase::serverTarget('not a url', 'postgresql')),
            'badPgScheme' => self::captureErr(static fn () => RemoteDatabase::serverTarget('socket:///var/run/pg', 'postgresql')),
            'badMysqlScheme' => self::captureErr(static fn () => RemoteDatabase::serverTarget('postgresql://a@db.public.test/x', 'mysql')),
            'multiHost' => self::captureErr(static fn () => RemoteDatabase::serverTarget('postgresql://u:p@a.test,b.test/db', 'postgresql', ['allowPrivateNetworks' => true])),
            'pathHost' => self::captureErr(static fn () => RemoteDatabase::serverTarget('postgresql://u:p@%2Fvar%2Frun/db', 'postgresql', ['allowPrivateNetworks' => true])),
            'badSetting' => self::captureErr(static fn () => RemoteDatabase::serverTarget('postgresql://u:p@db.public.test/db?host=127.0.0.1', 'postgresql', ['resolve' => $publicResolve])),
            'dupSetting' => self::captureErr(static fn () => RemoteDatabase::serverTarget('postgresql://u:p@db.public.test/db?sslmode=require&sslmode=disable', 'postgresql', ['resolve' => $publicResolve])),
            'privateRefused' => self::captureErr(static fn () => RemoteDatabase::serverTarget('postgresql://u:p@127.0.0.1/db', 'postgresql')),
            'rebindRefused' => self::captureErr(static fn () => RemoteDatabase::serverTarget('postgresql://u:p@rebind.test/db', 'postgresql', ['resolve' => $publicResolve])),
        ];

        $rootDir = sys_get_temp_dir().'/remdb-php-'.bin2hex(random_bytes(6));
        mkdir($rootDir, 0755, true);
        try {
            $insideFile = $rootDir.'/app.sqlite';
            $sqlitePathChecks = [
                'memory' => RemoteDatabase::sqliteFileWithin(':memory:', []),
                'noRootsErr' => self::captureErr(static fn () => RemoteDatabase::sqliteFileWithin($insideFile, [])),
                'outsideErr' => self::captureErr(static fn () => RemoteDatabase::sqliteFileWithin('/etc/passwd', [$rootDir])),
                'insideOk' => str_ends_with(RemoteDatabase::sqliteFileWithin($insideFile, [$rootDir]), '/app.sqlite'),
            ];
        } finally {
            self::rmdirRecursive($rootDir);
        }

        $sqlite = RemoteDatabase::connectRemote(['url' => ':memory:', 'type' => 'sqlite']);
        $sqlite->runQuery('CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
        $sqlite->runQuery("CREATE TABLE members (id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id), email TEXT NOT NULL DEFAULT 'x@y')");
        $sqlite->runQuery('CREATE UNIQUE INDEX idx_members_email ON members(email)');
        $sqlite->runQuery('INSERT INTO teams (id, name) VALUES (?, ?)', [1, 'Alpha']);
        $sqlite->runQuery('INSERT INTO members (id, team_id, email) VALUES (?, ?, ?)', [1, 1, 'a@b.com']);
        $sqlite->runQuery('INSERT INTO members (id, team_id, email) VALUES (?, ?, ?)', [2, 1, 'c@d.com']);
        $sqlite->runQuery('INSERT INTO members (id, team_id, email) VALUES (?, ?, ?)', [3, 1, 'e@f.com']);
        $schemas = $sqlite->listSchemas();
        $tables = $sqlite->listTables();
        $described = $sqlite->describeTable('main', 'members');
        $truncatedRes = $sqlite->runQuery('SELECT id, email FROM members ORDER BY id', [], ['maxRows' => 2]);
        $missingTableErr = self::captureErr(static fn () => $sqlite->describeTable('main', 'nope'));
        $sqlite->disconnect();
        $disconnectedErr = self::captureErr(static fn () => $sqlite->listSchemas());

        $roSqlite = RemoteDatabase::connectRemote(['url' => ':memory:', 'type' => 'sqlite', 'readonly' => true]);
        $readonlyErr = self::captureErr(static fn () => $roSqlite->runQuery('INSERT INTO x VALUES (1)'));
        $roSqlite->disconnect();

        $unsupportedErr = self::captureErr(static fn () => RemoteDatabase::connectRemote(['url' => 'x', 'type' => 'oracle']));
        $emptyUrlErr = self::captureErr(static fn () => RemoteDatabase::connectRemote(['url' => '', 'type' => 'sqlite']));

        self::assertSame($ref['mutatingCases'], $mutatingCases);
        self::assertSame($ref['pgTarget'], $pgTarget);
        self::assertSame($ref['pgVerifyFull']['connectionString'], $pgVerifyFull['connectionString']);
        self::assertSame($ref['pgVerifyFull']['sslRejectUnauthorized'], $pgVerifyFull['ssl']['rejectUnauthorized'] ?? null);
        self::assertSame($ref['pgV6'], $pgV6);
        self::assertSame($ref['mysqlTarget'], $mysqlTarget);
        self::assertSame($ref['mysqlPrivateAllowed']['connectionString'], $mysqlPrivateAllowed['connectionString']);

        foreach ($ref['targetErrors'] as $key => $expected) {
            self::assertSame($expected['code'], $targetErrors[$key]['code'] ?? null, "targetErrors.{$key}.code");
            self::assertSame($expected['message'], $targetErrors[$key]['message'] ?? null, "targetErrors.{$key}.message");
        }

        self::assertSame($ref['sqlitePathChecks']['memory'], $sqlitePathChecks['memory']);
        self::assertSame($ref['sqlitePathChecks']['noRootsErr']['code'], $sqlitePathChecks['noRootsErr']['code'] ?? null);
        self::assertSame($ref['sqlitePathChecks']['noRootsErr']['message'], $sqlitePathChecks['noRootsErr']['message'] ?? null);
        self::assertSame($ref['sqlitePathChecks']['outsideErr']['code'], $sqlitePathChecks['outsideErr']['code'] ?? null);
        self::assertSame($ref['sqlitePathChecks']['outsideErr']['message'], $sqlitePathChecks['outsideErr']['message'] ?? null);
        self::assertSame($ref['sqlitePathChecks']['insideOk'], $sqlitePathChecks['insideOk']);

        self::assertSame($ref['quoteId'], RemoteDatabase::quoteIdentifier('my"table'));
        self::assertSame($ref['parseDb'], [
            RemoteDatabase::parseMysqlDatabase('mysql://u:p@h:3306/my_db'),
            RemoteDatabase::parseMysqlDatabase('mysql://u:p@h:3306/'),
        ]);
        self::assertSame($ref['collectedIndexes'], RemoteDatabase::collectIndexes([
            ['index_name' => 'idx_ab', 'column_name' => 'a', 'is_unique' => true],
            ['index_name' => 'idx_ab', 'column_name' => 'b', 'is_unique' => true],
        ]));
        self::assertSame($ref['collectedFks'], RemoteDatabase::collectForeignKeys([
            ['constraint_name' => 'fk_1', 'column_name' => 'team_id', 'foreign_schema' => 'public', 'foreign_table' => 'teams', 'foreign_column' => 'id'],
        ]));

        self::assertSame($ref['schemas'], $schemas);
        self::assertSame($ref['tables'], $tables);
        self::assertSame($ref['described'], $described);
        self::assertSame($ref['truncatedRes'], [
            'columns' => array_map(static fn (array $c): string => $c['name'], $truncatedRes['columns']),
            'rows' => $truncatedRes['rows'],
            'rowCount' => $truncatedRes['rowCount'],
            'truncated' => $truncatedRes['truncated'] ?? false,
        ]);
        self::assertSame($ref['missingTableErr']['code'], $missingTableErr['code'] ?? null);
        self::assertSame($ref['missingTableErr']['message'], $missingTableErr['message'] ?? null);
        self::assertSame($ref['disconnectedErr']['code'], $disconnectedErr['code'] ?? null);
        self::assertSame($ref['disconnectedErr']['message'], $disconnectedErr['message'] ?? null);
        self::assertSame($ref['readonlyErr']['code'], $readonlyErr['code'] ?? null);
        self::assertSame($ref['readonlyErr']['message'], $readonlyErr['message'] ?? null);
        self::assertSame($ref['unsupportedErr']['code'], $unsupportedErr['code'] ?? null);
        self::assertSame($ref['unsupportedErr']['message'], $unsupportedErr['message'] ?? null);
        self::assertSame($ref['emptyUrlErr']['code'], $emptyUrlErr['code'] ?? null);
        self::assertSame($ref['emptyUrlErr']['message'], $emptyUrlErr['message'] ?? null);
    }

    public function test_formula_engine(): void
    {
        $ref = $this->reference('formula-engine');

        $range = FormulaEngine::parseCellRange('A1:B2');
        self::assertNotNull($range);
        $refs = [
            'colIdx' => array_map(FormulaEngine::columnLettersToIndex(...), ['A', 'Z', 'AA', 'AZ', 'XFD']),
            'colLet' => array_map(FormulaEngine::columnIndexToLetters(...), [0, 25, 26, 51, 16383]),
            'parsedRef' => [
                FormulaEngine::parseCellReference('A1'),
                FormulaEngine::parseCellReference('$BC$42'),
                FormulaEngine::parseCellReference('bad'),
            ],
            'parsedRange' => FormulaEngine::parseCellRange('B2:A1'),
            'formatted' => FormulaEngine::formatCellReference(['col' => 2, 'row' => 4]),
            'iterated' => FormulaEngine::iterateRange($range),
        ];

        $tokens = FormulaEngine::tokenize('SUM(A1:A3) + IF(B1>=10, "hi ""there""", -5%)');
        $ast = FormulaEngine::parseFormula('=2 ^ 3 ^ 2 + 10 * 2 - 4 / 2');
        $astRefs = FormulaEngine::collectReferences(FormulaEngine::parseFormula('=SUM(A1:B2) + C3'));
        $topo = FormulaEngine::topologicalSort(
            [
                'a' => ['b', 'c'],
                'b' => ['d'],
                'c' => ['d'],
                'x' => ['y'],
                'y' => ['x'],
            ],
            ['a', 'b', 'c', 'd', 'x', 'y'],
        );
        $cycleSorted = $topo['cycle'];
        sort($cycleSorted);

        $fixedNow = static fn (): DateTimeImmutable => new DateTimeImmutable('2026-06-15T12:30:00.000Z', new DateTimeZone('UTC'));
        $sheet = new FormulaSheet;
        $sheet->setValue('A1', 10);
        $sheet->setValue('A2', 20);
        $sheet->setValue('A3', 30);
        $sheet->setValue('B1', 'apple');
        $sheet->setValue('B2', 'apricot');
        $sheet->setValue('B3', 'banana');
        $sheet->setFormula('C1', '=SUM(A1:A3)');
        $sheet->setFormula('C2', '=C1 * 2');
        $beforeUpdate = [$sheet->getValue('C1'), $sheet->getValue('C2'), $sheet->getFormula('C1')];
        $sheet->setValue('A1', 100);
        $afterUpdate = [$sheet->getValue('C1'), $sheet->getValue('C2')];

        $formulas = [
            '=2 ^ 3 ^ 2',
            '=50% + 0.25',
            '="hello" & " " & 42',
            '=AVERAGE(A1:A3)',
            '=AVG(10, 20, 30)',
            '=MIN(A1:A3)',
            '=MAX(A1:A3)',
            '=COUNT(A1:B3)',
            '=COUNTA(A1:B3)',
            '=COUNTIF(A1:A3, ">25")',
            '=COUNTIF(B1:B3, "ap*")',
            '=SUMIF(B1:B3, "ap*", A1:A3)',
            '=IF(A2>10, "yes", "no")',
            '=AND(TRUE, 1, "TRUE")',
            '=OR(FALSE, 0, TRUE)',
            '=NOT(FALSE)',
            '=IFS(FALSE, 1, A2=20, 2, TRUE, 3)',
            '=SWITCH("b", "a", 1, "b", 2, 99)',
            '=IFERROR(1/0, "safe")',
            '=ISERROR(1/0)',
            '=ISNUMBER(A1)',
            '=ISBLANK(Z99)',
            '=CONCAT("A", "-", 1, TRUE)',
            '=LEFT("hello", 2)',
            '=RIGHT("hello", 2)',
            '=MID("abcdef", 2, 3)',
            '=LEN("hello")',
            '=TRIM("  a   b  ")',
            '=UPPER("Abc")',
            '=LOWER("AbC")',
            '=SUBSTITUTE("a-b-a", "a", "x")',
            '=SUBSTITUTE("a-b-a", "a", "x", 2)',
            '=ROUND(3.14159, 2)',
            '=ROUND(-1.5, 0)',
            '=ABS(-7.5)',
            '=MOD(-7, 3)',
            '=POWER(2, 10)',
            '=SQRT(81)',
            '=INT(3.9)',
            '=CEILING(2.1, 0.5)',
            '=FLOOR(2.9, 0.5)',
            '=YEAR(DATE(2026, 6, 15))',
            '=MONTH(DATE(2026, 6, 15))',
            '=DAY(DATE(2026, 6, 15))',
            '=TODAY()',
            '=NOW()',
            '=DATEDIFF(DATE(2024, 1, 15), DATE(2026, 6, 10), "Y")',
            '=DATEDIFF(DATE(2024, 1, 15), DATE(2026, 6, 10), "M")',
            '=DATEDIFF(DATE(2026, 6, 1), DATE(2026, 6, 15), "D")',
            '=1/0',
            '=UNKNOWNFN(1)',
            '=SQRT(-1)',
        ];
        $exprs = array_map(
            static fn (string $f): mixed => self::normalizeValue($sheet->evaluateFormula($f, ['now' => $fixedNow])),
            $formulas,
        );

        $sheet->setFormula('D1', '=D2 + 1');
        $sheet->setFormula('D2', '=D1 + 1');
        $circ = [$sheet->getValue('D1'), $sheet->getValue('D2')];

        $sheet->clear('A1');
        $afterClear = [$sheet->getValue('A1'), $sheet->getValue('C1'), $sheet->getValue('C2')];

        $stateless = FormulaEngine::evaluate(
            FormulaEngine::parseFormula('=A1 * 1.1'),
            static fn (array $c): mixed => ($c['col'] === 0 && $c['row'] === 0) ? 50 : null,
        );

        self::assertSame($ref['refs'], $refs);
        self::assertSame($ref['tokens'], $tokens);
        self::assertSame($ref['ast'], $ast);
        self::assertSame($ref['astRefs'], $astRefs);
        self::assertSame($ref['topo'], ['order' => $topo['order'], 'cycle' => $cycleSorted]);
        self::assertSame($ref['beforeUpdate'], $beforeUpdate);
        self::assertSame($ref['afterUpdate'], $afterUpdate);
        self::assertEquals($ref['exprs'], $exprs);
        self::assertSame($ref['circ'], $circ);
        self::assertSame($ref['afterClear'], $afterClear);
        self::assertEqualsWithDelta($ref['stateless'], $stateless, 1e-12);
    }

    public function test_git_workspace(): void
    {
        $ref = $this->reference('git-workspace');
        $exec = GitWorkspace::localExec();
        $run = static function (array $args, ?string $cwd = null) use ($exec): string {
            $res = $exec(array_values($args), $cwd === null ? [] : ['cwd' => $cwd]);
            if ($res['exitCode'] !== 0) {
                throw new RuntimeException('git '.implode(' ', $args).' failed: '.$res['stderr']);
            }

            return trim($res['stdout']);
        };

        $base = sys_get_temp_dir().'/gitws-php-'.bin2hex(random_bytes(6));
        mkdir($base, 0755, true);
        try {
            $ws = $base.'/ws';
            $archiveDir = $base.'/archive';
            $scratchDir = $base.'/scratch';
            $externalRemote = $base.'/external-origin.git';
            mkdir($ws, 0755, true);
            mkdir($archiveDir, 0755, true);
            mkdir($scratchDir, 0755, true);

            $run(['init', '--bare', '-b', 'main', $externalRemote]);

            $run(['init', '-b', 'main', $ws]);
            $run(['config', 'user.name', 'Test'], $ws);
            $run(['config', 'user.email', 'test@example.com'], $ws);
            file_put_contents($ws.'/.gitignore', "api/\nmirror.git/\nempty-mirror.git/\nnode_modules/\n");
            file_put_contents($ws.'/README.md', "root\n");
            $run(['add', '-A'], $ws);
            $run(['commit', '-m', 'init root'], $ws);
            $run(['remote', 'add', 'origin', $externalRemote], $ws);
            $run(['push', '-u', 'origin', 'main'], $ws);

            $apiDir = $ws.'/api';
            mkdir($apiDir, 0755, true);
            $run(['init', '-b', 'main', $apiDir]);
            $run(['config', 'user.name', 'Test'], $apiDir);
            $run(['config', 'user.email', 'test@example.com'], $apiDir);
            file_put_contents($apiDir.'/index.ts', "export const x = 1\n");
            $run(['add', '-A'], $apiDir);
            $run(['commit', '-m', 'init api'], $apiDir);
            $run(['config', 'status.showUntrackedFiles', 'no'], $apiDir);
            $hookFile = $apiDir.'/.git/hooks/prepare-commit-msg';
            file_put_contents($hookFile, "#!/bin/sh\nexit 1\n");
            chmod($hookFile, 0755);
            file_put_contents($apiDir.'/new-feature.ts', "export const y = 2\n");

            $mirrorDir = $ws.'/mirror.git';
            $run(['init', '--bare', '-b', 'main', $mirrorDir]);
            $run(['remote', 'add', 'localmirror', $mirrorDir], $apiDir);
            $run(['push', 'localmirror', 'main'], $apiDir);
            $emptyMirrorDir = $ws.'/empty-mirror.git';
            $run(['init', '--bare', '-b', 'main', $emptyMirrorDir]);

            $vendored = $ws.'/node_modules/vendored';
            mkdir($vendored, 0755, true);
            $run(['init', '-b', 'main', $vendored]);

            $discovered = GitWorkspace::discoverRepos($exec, $ws);
            $headExternal = GitWorkspace::headOnRemote($exec, $ws, 'origin', ['workspaceRoot' => $ws]);
            $headInWorkspace = GitWorkspace::headOnRemote($exec, $apiDir, 'localmirror', ['workspaceRoot' => $ws]);
            $headInWorkspaceNoRoot = GitWorkspace::headOnRemote($exec, $apiDir, 'localmirror');

            $cleanCheckpoint = GitWorkspace::checkpointRepo($exec, $ws, 'chore: checkpoint');
            $apiCheckpointSha = GitWorkspace::checkpointRepo($exec, $apiDir, 'chore: checkpoint');
            $bareCheckpointErr = self::captureErr(static fn () => GitWorkspace::checkpointRepo($exec, $mirrorDir, 'chore: bare'));

            $rootBundle = $archiveDir.'/root.bundle';
            $apiBundle = $archiveDir.'/api.bundle';
            $mirrorBundle = $archiveDir.'/mirror.bundle';
            GitWorkspace::bundleRepo($exec, $ws, $rootBundle);
            GitWorkspace::bundleRepo($exec, $apiDir, $apiBundle);
            GitWorkspace::bundleRepo($exec, $mirrorDir, $mirrorBundle);
            $emptyBareErr = self::captureErr(static fn () => GitWorkspace::bundleRepo($exec, $emptyMirrorDir, $archiveDir.'/empty.bundle'));

            $verifyHeaderOk = GitWorkspace::verifyBundle($exec, $apiBundle, $base.'/verify-hdr');
            $verifyRestorableOk = GitWorkspace::verifyBundleRestorable($exec, $apiBundle, $base.'/verify-rest');
            $truncatedBundle = $archiveDir.'/truncated.bundle';
            file_put_contents($truncatedBundle, "# v2 git bundle\n\n");
            $verifyTruncatedRestorable = GitWorkspace::verifyBundleRestorable($exec, $truncatedBundle, $base.'/verify-trunc');

            $conflictRestoreErr = self::captureErr(static fn () => GitWorkspace::restoreRepo($exec, $apiBundle, $base.'/conflict-dest', ['headBranch' => 'main', 'detachedHead' => true]));

            $reportOk = GitWorkspace::verifyWorkspaceReconstruction(
                $exec,
                $ws,
                [
                    ['repoPath' => '.', 'bundlePath' => $rootBundle],
                    ['repoPath' => 'api', 'bundlePath' => $apiBundle],
                    ['repoPath' => 'mirror.git', 'bundlePath' => $mirrorBundle],
                ],
                $scratchDir,
            );

            file_put_contents($apiDir.'/unsaved.txt', "unsaved\n");
            $scratchDir2 = $base.'/scratch2';
            mkdir($scratchDir2, 0755, true);
            $reportDirty = GitWorkspace::verifyWorkspaceReconstruction(
                $exec,
                $ws,
                [
                    ['repoPath' => '.', 'bundlePath' => $rootBundle],
                    ['repoPath' => 'api', 'bundlePath' => $apiBundle],
                    ['repoPath' => 'mirror.git', 'bundlePath' => $mirrorBundle],
                ],
                $scratchDir2,
            );

            self::assertSame($ref['constants'], [
                'DEFAULT_SKIP_DIRS' => GitWorkspace::DEFAULT_SKIP_DIRS,
                'UNREADABLE_REASONS' => GitWorkspace::UNREADABLE_REASONS,
                'RECONSTRUCTION_MISMATCH_KINDS' => GitWorkspace::RECONSTRUCTION_MISMATCH_KINDS,
            ]);
            self::assertSame($ref['discoveredRepos'], array_map(static fn (array $r): array => [
                'path' => $r['path'],
                'branch' => $r['branch'],
                'bare' => $r['bare'],
                'dirty' => $r['dirty'],
                'hasHeadSha' => $r['headSha'] !== null,
                'headOnRemoteTrackingRef' => $r['headOnRemoteTrackingRef'],
                'remotesContainingHead' => $r['remotesContainingHead'],
                'remoteNames' => array_map(static fn (array $rem): string => $rem['name'], $r['remotes']),
            ], $discovered['repos']));
            self::assertSame($ref['unreadablePathsAndPrefixes'], array_map(static fn (array $u): array => [
                'path' => $u['path'],
                'prefix' => explode(':', $u['reason'], 2)[0],
            ], $discovered['unreadable']));
            self::assertSame($ref['headExternal'], $headExternal);
            self::assertSame($ref['headInWorkspace'], $headInWorkspace);
            self::assertSame($ref['headInWorkspaceNoRoot'], $headInWorkspaceNoRoot);
            self::assertSame($ref['cleanCheckpoint'], $cleanCheckpoint);
            self::assertSame($ref['apiCheckpointCommitted'], is_string($apiCheckpointSha) && strlen($apiCheckpointSha) === 40);
            self::assertSame($ref['bareCheckpointErrContains'], str_contains($bareCheckpointErr['message'] ?? '', 'BARE repository'));
            self::assertSame($ref['emptyBareErrContains'], str_contains($emptyBareErr['message'] ?? '', 'EMPTY BARE repository'));
            self::assertSame($ref['verifyHeaderOk'], $verifyHeaderOk);
            self::assertSame($ref['verifyRestorableOk'], $verifyRestorableOk);
            self::assertSame($ref['verifyTruncatedRestorable'], $verifyTruncatedRestorable);
            self::assertSame($ref['conflictRestoreErrContains'], str_contains($conflictRestoreErr['message'] ?? '', 'only one may be given'));
            self::assertSame($ref['reportOk'], $reportOk);
            self::assertSame($ref['reportDirty'], [
                'ok' => $reportDirty['ok'],
                'checkedRepos' => $reportDirty['checkedRepos'],
                'mismatchKinds' => array_map(static fn (array $m): array => ['kind' => $m['kind'], 'path' => $m['path']], $reportDirty['mismatches']),
            ]);
        } finally {
            self::rmdirRecursive($base);
        }
    }

    public function test_leaderboard(): void
    {
        $ref = $this->reference('leaderboard');
        $now = new DateTimeImmutable('2026-06-17T14:00:00.000Z', new DateTimeZone('UTC'));

        $windows = [
            'daily' => Leaderboard::resolveWindow('daily', $now),
            'weekly' => Leaderboard::resolveWindow('weekly', $now),
            'monthly' => Leaderboard::resolveWindow('monthly', $now),
            'allTime' => Leaderboard::resolveWindow('all-time', $now),
            'custom' => Leaderboard::resolveWindow([
                'start' => new DateTimeImmutable('2026-06-01T00:00:00.000Z', new DateTimeZone('UTC')),
                'end' => new DateTimeImmutable('2026-06-10T00:00:00.000Z', new DateTimeZone('UTC')),
            ]),
        ];
        $windowChecks = [
            Leaderboard::isInWindow(new DateTimeImmutable('2026-06-17T00:00:00.000Z', new DateTimeZone('UTC')), $windows['daily']),
            Leaderboard::isInWindow(new DateTimeImmutable('2026-06-18T00:00:00.000Z', new DateTimeZone('UTC')), $windows['daily']),
            Leaderboard::isInWindow(new DateTimeImmutable('2026-06-16T23:59:59.999Z', new DateTimeZone('UTC')), $windows['daily']),
        ];
        $windowErrors = [
            'badCustom' => self::captureErr(static fn () => Leaderboard::resolveWindow([
                'start' => new DateTimeImmutable('2026-06-10T00:00:00Z'),
                'end' => new DateTimeImmutable('2026-06-01T00:00:00Z'),
            ])),
            'unknown' => self::captureErr(static fn () => Leaderboard::resolveWindow('yearly', $now)),
        ];

        $events = [
            ['user_id' => 'u-bob', 'value' => 50, 'when' => new DateTimeImmutable('2026-06-17T08:00:00.000Z')],
            ['user_id' => 'u-alice', 'value' => 20, 'when' => new DateTimeImmutable('2026-06-17T06:00:00.000Z')],
            ['user_id' => 'u-alice', 'value' => 30, 'when' => new DateTimeImmutable('2026-06-17T10:00:00.000Z')],
            ['user_id' => 'u-carol', 'value' => 90, 'when' => new DateTimeImmutable('2026-06-17T07:00:00.000Z')],
            ['user_id' => 'u-dave', 'value' => 10, 'when' => new DateTimeImmutable('2026-06-17T09:00:00.000Z')],
            ['user_id' => 'u-old', 'value' => 500, 'when' => new DateTimeImmutable('2026-06-15T09:00:00.000Z')],
            ['user_id' => 'u-scoped', 'value' => 999, 'when' => new DateTimeImmutable('2026-06-17T09:00:00.000Z'), 'scopeKey' => 'class-1'],
        ];

        $pure = [
            'sumEarliest' => Leaderboard::computeLeaderboard(['events' => $events, 'options' => ['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'tieBreak' => 'earliest']]),
            'sumUserId' => Leaderboard::computeLeaderboard(['events' => $events, 'options' => ['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'tieBreak' => 'user_id']]),
            'max' => Leaderboard::computeLeaderboard(['events' => $events, 'options' => ['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'tieBreak' => 'user_id'], 'aggregation' => 'max']),
            'count' => Leaderboard::computeLeaderboard(['events' => $events, 'options' => ['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'tieBreak' => 'user_id'], 'aggregation' => 'count']),
            'latest' => Leaderboard::computeLeaderboard(['events' => $events, 'options' => ['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'tieBreak' => 'user_id'], 'aggregation' => 'latest']),
            'scoped' => Leaderboard::computeLeaderboard(['events' => $events, 'options' => ['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'scopeKey' => 'class-1']]),
            'paged' => Leaderboard::computeLeaderboard(['events' => $events, 'options' => ['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'tieBreak' => 'earliest', 'offset' => 1, 'limit' => 2]]),
            'negLimitErr' => self::captureErr(static fn () => Leaderboard::computeLeaderboard(['events' => $events, 'options' => ['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'limit' => -1]])),
        ];

        $conn = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
        $conn->getSchemaBuilder()->create('leaderboard_events', static function (Blueprint $table): void {
            $table->string('id')->primary();
            $table->string('user_id');
            $table->string('metric');
            $table->float('value');
            $table->string('scope_key')->nullable();
            $table->string('occurred_at');
        });
        $conn->getSchemaBuilder()->create('leaderboard_rollups', static function (Blueprint $table): void {
            $table->string('id')->primary();
            $table->string('metric');
            $table->string('window_kind');
            $table->string('window_start');
            $table->string('window_end');
            $table->string('scope_key')->nullable();
            $table->string('user_id');
            $table->float('score');
            $table->integer('rank');
        });
        $store = new SqliteStore($conn);
        $lb = new Leaderboard($store);

        $lb->recordMetric('u-1', 'xp', 40, new DateTimeImmutable('2026-06-17T05:00:00.000Z'));
        $lb->recordMetric('u-2', 'xp', 60, new DateTimeImmutable('2026-06-17T06:00:00.000Z'));
        $lb->recordMetric('u-1', 'xp', 20, new DateTimeImmutable('2026-06-17T07:00:00.000Z'));
        $lb->recordMetric('u-3', 'xp', 100, new DateTimeImmutable('2026-06-17T07:00:00.000Z'), 'cohort-a');

        $svcGlobal = $lb->getLeaderboard(['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'tieBreak' => 'earliest']);
        $svcScoped = $lb->getLeaderboard(['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'scopeKey' => 'cohort-a']);
        $svcRollup = $lb->rollupLeaderboard(['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'tieBreak' => 'earliest']);
        $rollupCount = count($store->findMany('leaderboard_rollups', ['where' => [['field' => 'metric', 'operator' => '=', 'value' => 'xp']]]));
        $lb->deleteEvents('xp', 'cohort-a');
        $svcScopedAfterDelete = $lb->getLeaderboard(['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'scopeKey' => 'cohort-a']);
        $svcGlobalStillThere = $lb->getLeaderboard(['metric' => 'xp', 'window' => 'daily', 'now' => $now, 'tieBreak' => 'earliest']);
        $nonFiniteErr = self::captureErr(static fn () => $lb->recordMetric('u-1', 'xp', INF));

        self::assertSame($ref['windows'], self::normalizeValue($windows));
        self::assertSame($ref['windowChecks'], $windowChecks);
        self::assertSame($ref['windowErrors']['badCustom']['message'], $windowErrors['badCustom']['message'] ?? null);
        self::assertSame($ref['windowErrors']['unknown']['message'], $windowErrors['unknown']['message'] ?? null);
        self::assertSame($ref['pure']['sumEarliest'], $pure['sumEarliest']);
        self::assertSame($ref['pure']['sumUserId'], $pure['sumUserId']);
        self::assertSame($ref['pure']['max'], $pure['max']);
        self::assertSame($ref['pure']['count'], $pure['count']);
        self::assertSame($ref['pure']['latest'], $pure['latest']);
        self::assertSame($ref['pure']['scoped'], $pure['scoped']);
        self::assertSame($ref['pure']['paged'], $pure['paged']);
        self::assertSame($ref['pure']['negLimitErr']['message'], $pure['negLimitErr']['message'] ?? null);
        self::assertSame($ref['svcGlobal'], $svcGlobal);
        self::assertSame($ref['svcScoped'], $svcScoped);
        self::assertSame($ref['svcRollup'], $svcRollup);
        self::assertSame($ref['rollupCount'], $rollupCount);
        self::assertSame($ref['svcScopedAfterDelete'], $svcScopedAfterDelete);
        self::assertSame($ref['svcGlobalStillThere'], $svcGlobalStillThere);
        self::assertStringContainsString('recordMetric value must be finite', $nonFiniteErr['message'] ?? '');
    }

    public function test_openapi(): void
    {
        OpenApi::clearOperationSources();
        $ref = $this->reference('openapi');

        $pathNorms = [OpenApi::normalizePath('/users/:id/posts/:post_id'), OpenApi::normalizePath('/users/{id}')];
        $jsonSchemaChecks = [
            OpenApi::isJsonSchema(['type' => 'string']),
            OpenApi::isJsonSchema(['$ref' => '#/components/schemas/User']),
            OpenApi::isJsonSchema(['enum' => ['a', 'b']]),
            OpenApi::isJsonSchema(['const' => 1]),
            OpenApi::isJsonSchema([]),
            OpenApi::isJsonSchema('nope'),
        ];

        $missingInfoErr = self::captureErr(static fn () => OpenApi::defineOpenApi(['info' => ['title' => '', 'version' => '1.0.0']]));

        $doc = OpenApi::defineOpenApi([
            'info' => ['title' => 'Demo API', 'version' => '1.2.3', 'description' => 'Test spec'],
            'components' => [
                'schemas' => [
                    'User' => [
                        'type' => 'object',
                        'required' => ['email', 'role'],
                        'additionalProperties' => false,
                        'properties' => [
                            'email' => ['type' => 'string', 'minLength' => 5, 'pattern' => '^[^@]+@[^@]+$'],
                            'role' => ['type' => 'string', 'enum' => ['admin', 'member']],
                            'age' => ['type' => 'integer', 'minimum' => 18, 'maximum' => 120],
                        ],
                    ],
                    'Slash/Name~1' => ['type' => 'string', 'const' => 'ok'],
                ],
            ],
        ]);

        $userResolved = OpenApi::resolveRef($doc, '#/components/schemas/User');
        $slashResolved = OpenApi::resolveRef($doc, '#/components/schemas/Slash~1Name~01');
        $refResolved = [
            is_array($userResolved) ? ($userResolved['type'] ?? null) : null,
            is_array($slashResolved) ? ($slashResolved['const'] ?? null) : null,
            OpenApi::resolveRef($doc, '#/missing/path'),
            OpenApi::resolveRef($doc, 'external.json#/foo'),
        ];

        $route = [
            'method' => 'post',
            'path' => '/orgs/:orgId/users',
            'summary' => 'Create user',
            'operationId' => 'createOrgUser',
            'tags' => ['users'],
            'request' => [
                'params' => [
                    'type' => 'object',
                    'required' => ['orgId'],
                    'properties' => ['orgId' => ['type' => 'string', 'minLength' => 2, 'description' => 'Organization ID']],
                ],
                'query' => [
                    'type' => 'object',
                    'properties' => ['dryRun' => ['type' => 'string', 'enum' => ['true', 'false']]],
                ],
                'headers' => [
                    'type' => 'object',
                    'required' => ['x-request-id'],
                    'properties' => ['x-request-id' => ['type' => 'string', 'minLength' => 3]],
                ],
                'body' => ['$ref' => '#/components/schemas/User'],
                'bodyDescription' => 'User payload',
            ],
            'response' => [
                '201' => ['type' => 'object', 'properties' => ['id' => ['type' => 'string']]],
                '204' => ['description' => 'No Content'],
            ],
        ];

        $op = OpenApi::routeToOperation($route);
        OpenApi::annotateOperation($route, $op, $doc);
        OpenApi::addRouteToDoc($doc, $route, $op);

        $validRes = OpenApi::validateRequest($op, [
            'params' => ['orgId' => 'org-1'],
            'query' => ['dryRun' => 'true'],
            'headers' => ['x-request-id' => 'req-123'],
            'body' => ['email' => 'ada@example.com', 'role' => 'admin', 'age' => 30],
        ]);
        $invalidRes = OpenApi::validateRequest($op, [
            'params' => ['orgId' => 'x'],
            'query' => ['dryRun' => 'maybe'],
            'headers' => [],
            'body' => ['email' => 'bad', 'role' => 'guest', 'age' => 12, 'extra' => true],
        ]);

        $comboOp = OpenApi::routeToOperation([
            'method' => 'post',
            'path' => '/combo',
            'request' => [
                'body' => [
                    'type' => 'object',
                    'properties' => [
                        'a' => ['anyOf' => [['type' => 'string'], ['type' => 'integer']]],
                        'b' => ['oneOf' => [['type' => 'number', 'minimum' => 0], ['type' => 'number', 'maximum' => 10]]],
                        'c' => ['$ref' => '#/components/schemas/DoesNotExist'],
                    ],
                ],
            ],
        ]);
        OpenApi::annotateOperation(['method' => 'post', 'path' => '/combo'], $comboOp, $doc);
        $comboInvalid = OpenApi::validateRequest($comboOp, ['body' => ['a' => true, 'b' => 5, 'c' => 'x']]);

        $handler = OpenApi::createOpenApiHandler($doc);
        $hGet = $handler(['method' => 'GET']);
        $hHead = $handler(['method' => 'HEAD']);
        $hPost = $handler(['method' => 'POST']);

        self::assertSame($ref['pathNorms'], $pathNorms);
        self::assertSame($ref['jsonSchemaChecks'], $jsonSchemaChecks);
        self::assertSame($ref['missingInfoErr']['message'], $missingInfoErr['message'] ?? null);
        self::assertSame($ref['refResolved'], $refResolved);
        self::assertSame($ref['doc'], $doc);
        self::assertSame($ref['validRes'], $validRes);
        self::assertSame($ref['invalidRes'], $invalidRes);
        self::assertSame($ref['comboInvalid'], $comboInvalid);
        self::assertSame($ref['hGet'], [
            'status' => $hGet['status'],
            'headers' => $hGet['headers'],
            'parsedOpenapi' => json_decode($hGet['body'], true, flags: JSON_THROW_ON_ERROR)['openapi'],
        ]);
        self::assertSame($ref['hHead'], $hHead);
        self::assertSame($ref['hPost'], $hPost);
    }

    public function test_realtime_rooms(): void
    {
        $ref = $this->reference('realtime-rooms');

        // Silent logger bond for hygiene (zero stdout).
        $bonds = new Bonds;
        $bonds->bond('logger', new class implements LogWriter
        {
            public function trace(mixed ...$args): void {}

            public function debug(mixed ...$args): void {}

            public function info(mixed ...$args): void {}

            public function warn(mixed ...$args): void {}

            public function error(mixed ...$args): void {}
        });

        $conn = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
        $conn->getSchemaBuilder()->create('realtime_rooms', static function (Blueprint $table): void {
            $table->string('id')->primary();
            $table->string('kind');
            $table->string('owner_id');
            $table->integer('capacity')->nullable();
            $table->string('join_code')->nullable();
            $table->boolean('is_public')->default(true);
            $table->string('created_at');
        });
        $conn->getSchemaBuilder()->create('realtime_room_members', static function (Blueprint $table): void {
            $table->string('room_id');
            $table->string('user_id');
            $table->string('role');
            $table->string('joined_at');
        });
        $store = new SqliteStore($conn);

        $transport = new class implements RealtimeServer
        {
            /** @var list<callable> */
            public array $listeners = [];

            public function listen(string $address): void {}

            public function onJoinRequest(callable $guard): void {}

            public function onMessage(callable $handler): void
            {
                $this->listeners[] = $handler;
            }

            public function onConnection(callable $handler): void {}

            public function onDisconnection(callable $handler): void {}

            public function broadcast(string $room, string $event, mixed $data): void
            {
                foreach ($this->listeners as $fn) {
                    $fn($room, 'server', $event, $data);
                }
            }

            public function sendTo(string $clientId, string $event, mixed $data): void {}

            public function createRoom(string $name, array $options = []): array
            {
                return ['id' => $name, 'name' => $name, 'clients' => []];
            }

            public function joinRoom(string $roomId, string $clientId): void {}

            public function leaveRoom(string $roomId, string $clientId): void {}

            public function getRooms(): array
            {
                return [];
            }

            public function getPresence(string $room): array
            {
                return [];
            }

            public function close(): void {}
        };

        $rooms = new RealtimeRooms($store, $transport);

        $errors = [
            'notFound' => (new RoomNotFoundError('r-missing'))->getMessage(),
            'capacity' => (new RoomCapacityExceededError('r-full', 2))->getMessage(),
            'joinCode' => (new InvalidJoinCodeError('r-priv'))->getMessage(),
            'unauthMember' => (new UnauthorizedRoomActionError('r-1', 'u-out'))->getMessage(),
            'unauthHost' => (new UnauthorizedRoomActionError('r-1', 'u-guest', 'host'))->getMessage(),
        ];

        $badCapErr = self::captureErr(static fn () => $rooms->createRoom(['kind' => 'quiz', 'ownerId' => 'u-host', 'capacity' => 0]));
        $room = $rooms->createRoom(['id' => 'room-1', 'kind' => 'quiz-session', 'ownerId' => 'u-host', 'capacity' => 2, 'joinCode' => 'SECRET']);
        $wrongCodeErr = self::captureErr(static fn () => $rooms->joinRoom('room-1', 'u-guest', 'WRONG'));
        $missingRoomErr = self::captureErr(static fn () => $rooms->joinRoom('nope', 'u-guest'));

        $guest1 = $rooms->joinRoom('room-1', 'u-guest', 'SECRET');
        $guest1Again = $rooms->joinRoom('room-1', 'u-guest', 'SECRET');
        $fullErr = self::captureErr(static fn () => $rooms->joinRoom('room-1', 'u-third', 'SECRET'));

        $membersBeforeLeave = $rooms->listMembers('room-1');
        $hostCanHost = $rooms->assertCanAct('room-1', 'u-host', 'host');
        $guestCanGuest = $rooms->assertCanAct('room-1', 'u-guest', 'guest');
        $guestCannotHost = self::captureErr(static fn () => $rooms->assertCanAct('room-1', 'u-guest', 'host'));
        $outsiderCannotAct = self::captureErr(static fn () => $rooms->assertCanAct('room-1', 'u-outsider'));

        $received = [];
        $unsub1 = $rooms->subscribe('room-1', static function (array $ev) use (&$received): void {
            $received[] = [
                'sub' => 1,
                'roomId' => $ev['roomId'],
                'kind' => $ev['kind'],
                'payload' => $ev['payload'],
                'sentAt' => $ev['sentAt']->format('Y-m-d\TH:i:s.v\Z'),
            ];
        });
        $unsub2 = $rooms->subscribe('room-1', static function (array $ev) use (&$received): void {
            $received[] = [
                'sub' => 2,
                'roomId' => $ev['roomId'],
                'kind' => $ev['kind'],
                'payload' => $ev['payload'],
                'sentAt' => $ev['sentAt']->format('Y-m-d\TH:i:s.v\Z'),
            ];
        });

        $sentAt = new DateTimeImmutable('2026-06-17T12:00:00.000Z', new DateTimeZone('UTC'));
        $b1 = $rooms->broadcast('room-1', ['kind' => 'question-asked', 'payload' => ['qid' => 1], 'sentAt' => $sentAt]);
        $unsub1();
        $unsub1();
        $b2 = $rooms->broadcast('room-1', ['kind' => 'answer-revealed', 'payload' => ['answer' => 'A'], 'sentAt' => $sentAt]);
        $unsub2();

        $rooms->leaveRoom('room-1', 'u-guest');
        $membersAfterLeave = $rooms->listMembers('room-1');
        $rooms->closeRoom('room-1');
        $afterCloseJoinErr = self::captureErr(static fn () => $rooms->joinRoom('room-1', 'u-guest', 'SECRET'));

        self::assertSame($ref['channel'], RealtimeRooms::channelFor('room-1'));
        self::assertSame($ref['errors'], $errors);
        self::assertSame($ref['badCapErr']['message'], $badCapErr['message'] ?? null);
        self::assertSame($ref['room'], [
            'id' => $room['id'],
            'kind' => $room['kind'],
            'ownerId' => $room['ownerId'],
            'capacity' => $room['capacity'] ?? null,
            'joinCode' => $room['joinCode'] ?? null,
            'isPublic' => $room['isPublic'],
        ]);
        self::assertSame($ref['wrongCodeErr']['message'], $wrongCodeErr['message'] ?? null);
        self::assertSame($ref['missingRoomErr']['message'], $missingRoomErr['message'] ?? null);
        self::assertSame($ref['guest1'], [
            'roomId' => $guest1['roomId'],
            'userId' => $guest1['userId'],
            'role' => $guest1['role'],
        ]);
        self::assertSame($ref['guest1AgainRole'], $guest1Again['role']);
        self::assertSame($ref['fullErr']['message'], $fullErr['message'] ?? null);
        self::assertSame($ref['membersBeforeLeave'], array_map(static fn (array $m): array => [
            'roomId' => $m['roomId'],
            'userId' => $m['userId'],
            'role' => $m['role'],
        ], $membersBeforeLeave));
        self::assertSame($ref['hostCanHostRole'], $hostCanHost['role']);
        self::assertSame($ref['guestCanGuestRole'], $guestCanGuest['role']);
        self::assertSame($ref['guestCannotHost']['message'], $guestCannotHost['message'] ?? null);
        self::assertSame($ref['outsiderCannotAct']['message'], $outsiderCannotAct['message'] ?? null);
        self::assertSame($ref['listenerCount'], count($transport->listeners));
        self::assertSame($ref['b1'], [
            'roomId' => $b1['roomId'],
            'kind' => $b1['kind'],
            'payload' => $b1['payload'],
            'sentAt' => $b1['sentAt']->format('Y-m-d\TH:i:s.v\Z'),
        ]);
        self::assertSame($ref['b2'], [
            'roomId' => $b2['roomId'],
            'kind' => $b2['kind'],
            'payload' => $b2['payload'],
            'sentAt' => $b2['sentAt']->format('Y-m-d\TH:i:s.v\Z'),
        ]);
        self::assertSame($ref['received'], $received);
        self::assertSame($ref['membersAfterLeave'], array_map(static fn (array $m): array => [
            'roomId' => $m['roomId'],
            'userId' => $m['userId'],
            'role' => $m['role'],
        ], $membersAfterLeave));
        self::assertSame($ref['afterCloseJoinErr']['message'], $afterCloseJoinErr['message'] ?? null);
    }
}
