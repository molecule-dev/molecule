<?php

declare(strict_types=1);

namespace Molecule\VendorTests;

use Molecule\Providers\OpenAIEmbeddings;
use PHPUnit\Framework\TestCase;

final class LiveEmbeddingsTest extends TestCase
{
    public function test_openai(): void
    {
        if (! getenv('OPENAI_API_KEY')) {
            self::markTestSkipped('Requires OpenAI credentials');
        }
        $result = (new OpenAIEmbeddings(['baseUrl' => 'https://api.openai.com']))->embed(['input' => 'Molecule contract', 'dimensions' => 16]);
        self::assertSame('text-embedding-3-small', $result['model']);
        self::assertCount(1, $result['embeddings']);
        self::assertCount(16, $result['embeddings'][0]);
        self::assertGreaterThan(0, $result['usage']['totalTokens']);
        self::assertEqualsWithDelta(1, array_sum(array_map(static fn (float $n) => $n * $n, $result['embeddings'][0])), 0.01);
    }
}
