<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Providers\MysqlArchive;
use Molecule\Providers\PostgresqlArchive;
use Molecule\Providers\SqliteArchive;
use PDO;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\ExecutableFinder;
use Symfony\Component\Process\Process;

final class ArchiveSqlTest extends TestCase
{
    private string $root;

    protected function setUp(): void
    {
        $this->root = sys_get_temp_dir().'/archive-'.bin2hex(random_bytes(8));
        mkdir($this->root, 0700);
    }

    protected function tearDown(): void
    {
        foreach (glob($this->root.'/*') ?: [] as $path) {
            unlink($path);
        }
        rmdir($this->root);
    }

    public function test_sqlite(): void
    {
        $this->compare('sqlite', SqliteArchive::class);
    }

    public function test_mysql(): void
    {
        $this->compare('mysql', MysqlArchive::class);
    }

    public function test_postgresql(): void
    {
        $this->compare('postgresql', PostgresqlArchive::class);
    }

    /** @param class-string<SqliteArchive|MysqlArchive|PostgresqlArchive> $class */
    private function compare(string $kind, string $class): void
    {
        $ref = new Process(['node', __DIR__.'/published/archive.mjs', $this->root]);
        $spec = json_decode($ref->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$kind];
        self::assertCount($kind === 'sqlite' ? 6 : 5, $spec['cases']);
        foreach ($spec['cases'] as $case) {
            $provider = new $class(fn ($id) => $case['sources']);
            self::assertSame($spec['kind'], $provider->kind);
            $input = ['projectId' => 'test π', 'workDir' => $this->root];
            try {
                if ($case['records'] !== null) {
                    $provider->restore($input + ['records' => $case['records'], 'partPath' => static fn () => throw new RuntimeException('unexpected read')]);
                    self::fail('must refuse invalid restore');
                } else {
                    $capture = $provider->capture($input);
                    self::assertSame($case['result'], $capture);
                }
            } catch (RuntimeException $e) {
                self::assertSame($case['error'], $e->getMessage());
            }
        }
        if ($class === SqliteArchive::class) {
            return;
        }
        self::assertCount(4, $spec['urls']);
        foreach ($spec['urls'] as $case) {
            try {
                $parsed = $class::parseConnection($case['url']);
                self::assertSame($case['connection'], $parsed);
            } catch (RuntimeException $e) {
                self::assertSame($case['error'], $e->getMessage());
            }
        }
    }

    public function test_live_sqlite_dump(): void
    {
        if (! (new ExecutableFinder)->find('sqlite3')) {
            self::markTestSkipped('Install sqlite3 for the archive CLI comparison.');
        }
        $db = $this->root.'/db #π.sqlite';
        $pdo = new PDO('sqlite:'.$db);
        $pdo->exec("CREATE TABLE a(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO a VALUES(1,'hello π');");
        unset($pdo);
        $provider = new SqliteArchive(fn () => [$db]);
        $input = ['projectId' => 'test π', 'workDir' => $this->root];
        $ref = new Process(['node', __DIR__.'/published/archive.mjs', $this->root, $db]);
        $expected = json_decode($ref->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)['sqlite']['capture'];
        $actual = $provider->capture($input);
        $actual['parts'][0]['content'] = base64_encode($actual['parts'][0]['content']);
        self::assertSame($expected, $actual);
        unlink($db);
        $provider->restore($input + ['records' => $expected['records'], 'partPath' => fn () => $this->root.'/npm.sql']);
        $pdo = new PDO('sqlite:'.$db);
        $statement = $pdo->query('SELECT value FROM a WHERE id=1');
        self::assertInstanceOf(\PDOStatement::class, $statement);
        self::assertSame('hello π', $statement->fetchColumn());
    }
}
