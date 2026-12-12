<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use Molecule\Core\VectorStore;
use Molecule\Providers\Chroma;
use Molecule\Providers\MemoryVectorStore;
use Molecule\Providers\PgVector;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class VectorTest extends TestCase
{
    public function test_memory(): void
    {
        $this->compare(new MemoryVectorStore, '');
    }

    public function test_chroma(): void
    {
        $url = getenv('MOLECULE_TEST_CHROMA_URL');
        if (! $url || parse_url($url, PHP_URL_HOST) !== '127.0.0.1') {
            self::markTestSkipped('Requires local Chroma.');
        }
        $prefix = 'test_'.bin2hex(random_bytes(6)).'_';
        $this->compare(new Chroma(new Client, $url, $prefix), $prefix);
    }

    public function test_pgvector(): void
    {
        $u = parse_url((string) getenv('MOLECULE_TEST_POSTGRESQL_URL'));
        if (! isset($u['host'],$u['user'],$u['port'],$u['path']) || ! in_array($u['host'], ['127.0.0.1', 'localhost'], true)) {
            self::markTestSkipped('Requires local pgvector.');
        }
        $name = trim($u['path'], '/');
        $db = new PDO("pgsql:host={$u['host']};port={$u['port']};dbname=$name", rawurldecode($u['user']), rawurldecode($u['pass'] ?? ''));
        $prefix = 'test_'.bin2hex(random_bytes(6)).'_';
        try {
            $this->compare(new PgVector($db, tablePrefix: $prefix), $prefix);
        } finally {
            foreach (['case_cosine', 'case_euclidean', 'case_inner_product', 'collections'] as $suffix) {
                $db->exec('DROP TABLE IF EXISTS "public"."'.$prefix.$suffix.'"');
            }
        }
    }

    private function compare(VectorStore $p, string $prefix): void
    {
        $kind = $p->name;
        $records = [
            ['id' => 'a', 'embedding' => [1, 0, 0], 'metadata' => ['group' => 'one', 'count' => 3], 'content' => 'apple'],
            ['id' => 'b', 'embedding' => [0.5, 1, 0], 'metadata' => ['group' => 'two', 'count' => 2], 'content' => 'banana'],
            ['id' => 'c', 'embedding' => [-1, 0, 0], 'metadata' => ['group' => 'one', 'count' => 1], 'content' => 'cherry'],
        ];
        $base = ['embedding' => [1, 0, 0], 'topK' => 3];
        $queries = [$base, ['topK' => 1] + $base, ['minScore' => 0.6] + $base];
        foreach (['eq' => 2, 'ne' => 2, 'gt' => 1, 'gte' => 2, 'lt' => 3, 'lte' => 2, 'in' => [1, 3]] as $operator => $value) {
            $queries[] = $base + ['filter' => [['field' => 'count'] + compact('operator', 'value')]];
        }
        $queries[] = $base + ['filter' => [['field' => 'group', 'operator' => 'eq', 'value' => 'one'], ['field' => 'count', 'operator' => 'gt', 'value' => 1]]];
        $node = new Process(['node', __DIR__.'/published/vector.mjs']);
        $node->setInput(json_encode(compact('kind', 'prefix', 'records', 'queries'), JSON_THROW_ON_ERROR))->setTimeout(90);
        self::assertSame(0, $node->run(), 'The published '.$kind.' fixture failed.');
        $c = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        foreach (['cosine', 'euclidean', 'inner_product'] as $metric) {
            $collection = 'case_'.$metric;
            $p->createCollection(['name' => $collection, 'dimension' => 3, 'metric' => $metric]);
            try {
                self::assertSame($c[$metric]['collections'], $p->listCollections());
                $p->upsert(compact('collection', 'records'));
                $p->upsert(compact('collection') + ['records' => [$records[1]]]);
                foreach ($queries as $index => $query) {
                    $expected = $c[$metric]['result'][$index];
                    $actual = $p->query(compact('collection') + $query);
                    self::assertCount(count($expected), $actual);
                    foreach ($actual as $i => $row) {
                        self::assertEquals($expected[$i]['record'], $row['record']);
                        self::assertEqualsWithDelta($expected[$i]['score'], $row['score'], 1e-12);
                    }
                }
                self::assertEquals($c[$metric]['fetched'], $p->fetch(compact('collection') + ['ids' => ['a', 'missing']]));
                $p->delete(compact('collection') + ['ids' => ['a']]);
                self::assertSame($c[$metric]['after'], $p->fetch(compact('collection') + ['ids' => ['a']]));
            } finally {
                $p->deleteCollection($collection);
            }
        }
        self::assertSame([], $p->listCollections());
        if ($p instanceof PgVector) {
            self::assertSame($c['limits'], array_map($p::clampTopK(...), [0, 1.8, 10001, -1, 'abc']));
        }
        if ($p instanceof MemoryVectorStore) {
            $p->createCollection(['name' => 'size', 'dimension' => 3]);
            $errors = [];
            foreach ([fn () => $p->createCollection(['name' => 'size', 'dimension' => 2]), fn () => $p->upsert(['collection' => 'size', 'records' => [$records[0], ['id' => 'bad', 'embedding' => [1]]]]), fn () => $p->query(['collection' => 'other', 'embedding' => [1]])] as $run) {
                try {
                    $run();
                    self::fail('Expected rejection');
                } catch (\RuntimeException $e) {
                    $errors[] = $e->getMessage();
                }
            }
            self::assertSame($c['errors'], $errors);
            self::assertSame($c['atomic'], $p->fetch(['collection' => 'size', 'ids' => ['a']]));
        }
    }
}
