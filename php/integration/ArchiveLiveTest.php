<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Providers\MysqlArchive;
use Molecule\Providers\PostgresqlArchive;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ArchiveLiveTest extends TestCase
{
    public function test_mysql(): void
    {
        $this->compare('mysql', 'mysql');
    }

    public function test_postgresql(): void
    {
        $this->compare('postgresql', 'pgsql');
    }

    private function compare(string $kind, string $driver): void
    {
        $url = (string) getenv('MOLECULE_TEST_'.strtoupper($kind).'_URL');
        $parts = parse_url($url);
        self::assertIsArray($parts);
        if (! isset($parts['port'])) {
            self::fail('Missing database port');
        }
        self::assertSame('127.0.0.1', $parts['host'] ?? null);
        $dbName = 'archive_'.bin2hex(random_bytes(8));
        $work = sys_get_temp_dir().'/'.$dbName;
        mkdir($work, 0700);
        $dsn = "$driver:host=127.0.0.1;port=".$parts['port'].';dbname=';
        $user = rawurldecode($parts['user'] ?? '');
        $pass = rawurldecode($parts['pass'] ?? '');
        $admin = new PDO($dsn.trim($parts['path'] ?? '', '/'), $user, $pass);
        $admin->exec('CREATE DATABASE '.$dbName);
        try {
            $db = new PDO($dsn.$dbName, $user, $pass);
            $db->exec('CREATE TABLE sample(id INTEGER PRIMARY KEY, title VARCHAR(64))');
            $db->exec("INSERT INTO sample VALUES(1,'archive data')");
            $target = substr($url, 0, (int) strrpos($url, '/')).'/'.$dbName;
            $ref = new Process(['node', __DIR__.'/../tests/published/archive-live.mjs', $kind, $work]);
            $ref->setInput($target);
            $expected = json_decode($ref->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            $provider = $kind === 'mysql' ? new MysqlArchive(fn () => [$target]) : new PostgresqlArchive(fn () => [$target]);
            $input = ['projectId' => 'test', 'workDir' => $work];
            $actual = $provider->capture($input);
            self::assertSame($expected['records'], $actual['records']);
            self::assertSame($expected['meta'], $actual['parts'][0]['meta']);
            self::assertSame($expected['path'], $actual['parts'][0]['path']);
            self::assertNotEmpty($actual['parts'][0]['content']);
            file_put_contents($work.'/native.dump', $actual['parts'][0]['content']);
            foreach (['ref', 'native'] as $source) {
                $db->exec('DROP TABLE sample');
                $provider->restore($input + ['records' => $expected['records'], 'partPath' => fn () => $work.'/'.$source.'.dump']);
                $statement = $db->query('SELECT title FROM sample WHERE id=1');
                self::assertInstanceOf(\PDOStatement::class, $statement);
                self::assertSame('archive data', $statement->fetchColumn());
                unset($statement);
            }
        } finally {
            unset($db);
            $admin->exec('DROP DATABASE '.$dbName);
            foreach (glob($work.'/*') ?: [] as $file) {
                unlink($file);
            }
            rmdir($work);
        }
    }
}
