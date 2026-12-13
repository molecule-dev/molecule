<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Database\PostgresConnection;
use Molecule\Providers\PostgresSearch;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class PostgresSearchTest extends TestCase
{
    public function test_postgres_search(): void
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $url = getenv('MOLECULE_TEST_POSTGRESQL_URL');
        if (! $url) {
            self::markTestSkipped('Requires the loopback PostgreSQL service');
        }
        $parts = parse_url($url);
        self::assertSame('127.0.0.1', $parts['host'] ?? null);
        $prefix = 'contract_'.bin2hex(random_bytes(6)).'_';
        $node = new Process(['node', __DIR__.'/../integration/published/pg-search.mjs', $prefix], null, ['LOG_LEVEL' => 'silent']);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(31, $cases);
        $db = new PostgresConnection(new PDO('pgsql:host=127.0.0.1;port='.($parts['port'] ?? 5432).';dbname='.trim($parts['path'] ?? '', '/'), rawurldecode($parts['user'] ?? ''), rawurldecode($parts['pass'] ?? '')));
        $api = new PostgresSearch($db, tablePrefix: $prefix);
        try {
            foreach ($cases as $i => $case) {
                $op = $case['op'];
                try {
                    $actual = $api->$op('items-test', ...$case['args']);
                } catch (\RangeException $error) {
                    self::assertSame($case['error'] ?? null, $error->getMessage());

                    continue;
                }
                self::assertArrayNotHasKey('error', $case);
                $expected = $case['result'];
                if ($op === 'search') {
                    self::assertIsInt($actual['processingTimeMs']);
                    self::assertGreaterThanOrEqual(0, $actual['processingTimeMs']);
                    self::assertGreaterThanOrEqual(0, $expected['processingTimeMs']);
                    unset($actual['processingTimeMs'],$expected['processingTimeMs']);
                }
                self::assertSame($expected, json_decode(json_encode($actual, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR), "case $i $op");
            }
            self::assertNull($db->scalar('SELECT to_regclass(?)', [$prefix.'items_test']));
        } finally {
            $db->statement("DROP TABLE IF EXISTS {$prefix}items_test");
            $db->statement("DROP TABLE IF EXISTS {$prefix}schema_meta");
        }
    }
}
