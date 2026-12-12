<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Database\SQLiteConnection;
use Molecule\Providers\SqliteSearch;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class SqliteSearchTest extends TestCase
{
    public function test_sqlite_search(): void
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(['node', __DIR__.'/../integration/published/sqlite-search.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(28, $cases);
        $db = new SQLiteConnection(new PDO('sqlite::memory:'));
        $api = new SqliteSearch($db);
        foreach ($cases as $i => $case) {
            $op = $case['op'];
            try {
                $actual = $api->$op('商店 📚" ; --', ...$case['args']);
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
        self::assertSame(0, $db->scalar("select count(*) from sqlite_master where name like 'molecule_search_%'"));
    }
}
