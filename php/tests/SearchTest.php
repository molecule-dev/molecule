<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use Molecule\Bonds;
use Molecule\Core\Search;
use Molecule\Providers\Meilisearch;
use Molecule\Providers\Typesense;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class SearchTest extends TestCase
{
    public function test_meilisearch(): void
    {
        $this->compare('meilisearch');
    }

    public function test_typesense(): void
    {
        $this->compare('typesense');
    }

    private function compare(string $kind): void
    {
        $token = getenv(strtoupper($kind).'_API_KEY');
        if (! $token) {
            self::markTestSkipped('Requires a local search service');
        }
        $name = 'contract_'.bin2hex(random_bytes(10));
        $schema = ['fields' => ['title' => 'keyword', 'category' => 'keyword'], 'searchableFields' => ['title'], 'filterableFields' => ['category']];
        $first = ['title' => 'Molecule <example> & notes', 'category' => 'a'];
        $docs = [['id' => 'two', 'document' => ['title' => 'Compounds', 'category' => 'b']]];
        $query = ['text' => 'molecule', 'highlight' => true, 'perPage' => 2, 'filters' => ['category' => 'a'], 'facets' => ['category']];
        $node = new Process(['node', __DIR__.'/published/search.mjs']);
        $node->setInput(json_encode(compact('kind', 'name', 'schema', 'first', 'docs', 'query'), JSON_THROW_ON_ERROR))->setTimeout(180);
        self::assertSame(0, $node->run(), 'The published '.$kind.' provider failed the live fixture.');
        $search = new Search(new Bonds);
        $search->setProvider($kind === 'typesense' ? new Typesense(new Client, 'http://127.0.0.1:8108', $token) : new Meilisearch(new Client, 'http://127.0.0.1:7700', $token, 60000));
        $name .= '_php';
        $search->createIndex($name, $schema);
        try {
            $search->index($name, 'one', $first);
            $result = [$search->bulkIndex($name, []), $search->bulkIndex($name, $docs), $search->getDocument($name, 'one')];
            $page = $search->search($name, $query);
            self::assertGreaterThanOrEqual(0, $page['processingTimeMs']);
            unset($page['processingTimeMs']);
            self::assertSame('one', $page['hits'][0]['id']);
            self::assertStringContainsString('&lt;example&gt;', $page['hits'][0]['highlights']['title'][0]);
            $result[] = $page;
            $result[] = $search->suggest($name, 'mole', ['fields' => ['title'], 'limit' => 2]);
            foreach ([['text' => '', 'page' => 0], ['text' => '', 'filters' => ['bad field' => 'x']]] as $invalid) {
                try {
                    $search->search($name, $invalid);
                    self::fail('Allowed invalid request');
                } catch (\InvalidArgumentException|\RangeException $e) {
                    $result[] = $e->getMessage();
                }
            }
            $search->deleteDocument($name, 'one');
            $result[] = $search->getDocument($name, 'one');
            self::assertJsonStringEqualsJsonString($node->getOutput(), json_encode($result, JSON_THROW_ON_ERROR));
        } finally {
            $search->deleteIndex($name);
        }
    }
}
