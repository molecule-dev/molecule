<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\AIEmbeddings;
use Molecule\Core\AIVectorStore;
use Molecule\Core\I18n;
use Molecule\Core\MediaChatError;
use Molecule\Core\SemanticSearch;
use Molecule\Providers\LlmRag;
use Molecule\Providers\MemoryVectorStore;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class RagTest extends TestCase
{
    public function test_rag(): void
    {
        $node = new Process(['node', __DIR__.'/published/rag.mjs']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(8, $ref['cases']);
        $bonds = new Bonds;
        $embeddings = new AIEmbeddings($bonds);
        $vectors = new AIVectorStore($bonds);
        $vectors->setProvider(new MemoryVectorStore);
        $embeddings->setProvider(new class
        {
            /** @return list<int> */
            public function embedQuery(string $query): array
            {
                return $query === 'red' ? [1, 0] : [0, 1];
            }

            /** @param list<string> $docs
             * @return list<list<int>> */
            public function embedDocuments(array $docs): array
            {
                return array_map($this->embedQuery(...), $docs);
            }
        });
        $ai = new AI($bonds);
        $fixture = new class
        {
            /** @var list<array<string,mixed>> */
            public array $calls = [];

            /** @param array<string,mixed> $params
             * @return \Generator<int,array<string,mixed>> */
            public function chat(array $params): \Generator
            {
                $this->calls[] = $params;
                if (($params['model'] ?? null) === 'fail') {
                    yield ['type' => 'error', 'errorKey' => 'fixture'];

                    return;
                }
                yield ['type' => 'text', 'content' => 'Result '];
                yield ['type' => 'text', 'content' => '[1]'];
                yield ['type' => 'done', 'usage' => ['inputTokens' => 8, 'outputTokens' => 4]];
            }
        };
        $ai->setProvider('test', $fixture);
        $provider = new LlmRag(new SemanticSearch($embeddings, $vectors), $ai, new I18n($bonds));
        foreach ($ref['cases'] as $case) {
            $method = $case['method'];
            try {
                $result = $provider->$method($case['input']);
                self::assertArrayHasKey('result', $case);
                self::assertJsonStringEqualsJsonString(json_encode($case['result'], JSON_THROW_ON_ERROR), json_encode($result, JSON_THROW_ON_ERROR));
            } catch (\LogicException|MediaChatError $error) {
                self::assertSame($case['error'], $error->getMessage());
                self::assertSame($case['key'] ?? null, $error->errorKey ?? null);
            }
        }
        self::assertCount(5, $fixture->calls);
        self::assertSame($ref['calls'], $fixture->calls);
    }
}
