<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Database\MySqlConnection;
use Illuminate\Database\PostgresConnection;
use Illuminate\Database\SQLiteConnection;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Providers;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class DatabaseTest extends TestCase
{
    public function test_sqlite(): void
    {
        $this->compare('sqlite');
    }

    public function test_postgresql(): void
    {
        $this->compare('postgresql');
    }

    public function test_mysql(): void
    {
        $this->compare('mysql');
    }

    public function test_registry(): void
    {
        $database = new Database(new Bonds);
        self::assertFalse($database->hasPool());
        self::assertFalse($database->hasStore());
        $pool = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
        $database->setPool($pool);
        $database->setStore(new Providers\SqliteStore($pool));
        self::assertSame($pool, $database->connect());
        $database->query('CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT)');
        try {
            $database->transaction(function (Database $db) {
                $record = $db->getStore()->create('items', ['title' => 'sample']);
                self::assertIsArray($record['data']);
                self::assertArrayHasKey('id', $record['data']);
                self::assertIsString($record['data']['id']);
                self::assertMatchesRegularExpression('/^[0-9a-f-]{36}$/', $record['data']['id']);
                self::assertSame(1, $db->getStore()->count('items'));
                if ($record['affected'] === 1) {
                    throw new \RuntimeException('rollback');
                }
            });
            self::fail('Transaction did not propagate failure.');
        } catch (\RuntimeException $error) {
            self::assertSame('rollback', $error->getMessage());
        }
        self::assertSame(0, $database->getStore()->count('items'));
        self::assertSame(['rows' => [['n' => 2]], 'rowCount' => 1], $database->query('SELECT ? AS n', [2]));
        $database->end();
    }

    private function compare(string $kind): void
    {
        $dir = __DIR__.'/../integration/published';
        if (! is_dir($dir.'/node_modules')) {
            self::markTestSkipped('Install published integration references.');
        }
        if ($kind === 'sqlite') {
            $pool = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
            $store = new Providers\SqliteStore($pool);
        } else {
            $driver = $kind === 'mysql' ? 'mysql' : 'pgsql';
            $url = parse_url((string) getenv('MOLECULE_TEST_'.strtoupper($kind).'_URL'));
            if (! isset($url['host'],$url['user'],$url['path'],$url['port']) || ! in_array($url['host'], ['localhost', '127.0.0.1'], true)) {
                self::markTestSkipped('Requires a local database.');
            }
            $name = trim($url['path'], '/');
            $pdo = new PDO("$driver:host={$url['host']};port={$url['port']};dbname=$name", rawurldecode($url['user']), rawurldecode($url['pass'] ?? ''));
            if ($kind === 'mysql') {
                $pool = new MySqlConnection($pdo, $name, '', compact('driver'));
                $store = new Providers\MysqlStore($pool);
            } else {
                $pool = new PostgresConnection($pdo, $name, '', compact('driver'));
                $store = new Providers\PostgresStore($pool);
            }
        }
        $node = new Process(['node', $dir.'/database.mjs', $kind], null, ['LOG_LEVEL' => 'silent']);
        self::assertSame(0, $node->run(), 'The published database adapter failed.');
        $c = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $db = new Database(new Bonds);
        $flags = [$db->hasPool(), $db->hasStore()];
        $db->setPool($pool);
        $db->setStore($store);
        self::assertSame($c['flags'], [...$flags, $db->hasPool(), $db->hasStore()]);
        self::assertCount(38, $c['operations']);
        $table = 'case_'.bin2hex(random_bytes(8));
        $db->query("CREATE TABLE $table (id VARCHAR(64) PRIMARY KEY, title VARCHAR(120), qty INTEGER, note VARCHAR(64))");
        try {
            foreach ($c['operations'] as $i => $op) {
                $method = $op['method'];
                self::assertContains($method, ['create', 'findById', 'findOne', 'findMany', 'count', 'updateById', 'updateMany', 'deleteMany', 'deleteById']);
                try {
                    $result = $db->getStore()->$method($table, ...$op['args']);
                    self::assertArrayHasKey('result', $op, "$method #$i");
                    self::assertSame($op['result'], $result, "$method #$i");
                } catch (\InvalidArgumentException $e) {
                    self::assertArrayHasKey('error', $op);
                    self::assertSame($op['error'], $e->getMessage());
                }
            }
        } finally {
            $db->query("DROP TABLE $table");
            $db->end();
        }
    }
}
