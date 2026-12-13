<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Database\SQLiteConnection;
use Molecule\Providers\DatabaseAudit;
use Molecule\Providers\SqliteStore;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class DatabaseAuditTest extends TestCase
{
    public function test_database_audit(): void
    {
        $dir = __DIR__.'/../integration/published';
        if (! is_dir($dir.'/node_modules')) {
            self::markTestSkipped('Install the integration reference packages.');
        }
        $node = new Process(['node', $dir.'/audit.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $connection = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
        $connection->statement($ref['schema']);
        $store = new SqliteStore($connection);
        $api = new DatabaseAudit($store);
        foreach ($ref['rows'] as $row) {
            $store->create('audit_log', $row);
        }
        self::assertCount(8, $ref['cases']);
        self::assertSame(4, $ref['cases'][0]['result']['total']);
        foreach ($ref['cases'] as $case) {
            self::assertSame($case['result'], $api->query($case['options']));
            self::assertSame($case['json'], $api->export($case['options'], 'json'));
            self::assertSame($case['csv'], $api->export($case['options'], 'csv'));
        }
        $api->log($ref['sample']);
        $records = $api->query(['actor' => 'a'])['data'];
        self::assertCount(2, $records);
        foreach ($records as $record) {
            self::assertMatchesRegularExpression('/^[0-9a-f-]{36}$/D', $record['id']);
            self::assertMatchesRegularExpression('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/D', $record['timestamp']);
            unset($record['id'],$record['timestamp']);
            self::assertEquals($ref['sample'], $record);
        }
    }
}
