<?php

declare(strict_types=1);

namespace Molecule\VendorTests;

use Molecule\Providers\GeminiEmbeddings;
use PHPUnit\Framework\TestCase;

final class LiveGeminiTest extends TestCase
{
    public function test_gemini(): void
    {
        if (! getenv('GOOGLE_AI_API_KEY') && ! getenv('GEMINI_API_KEY')) {
            self::markTestSkipped('Requires Gemini credentials.');
        }
        $provider = new GeminiEmbeddings(['baseUrl' => 'https://generativelanguage.googleapis.com/v1beta']);
        $result = $provider->embed(['input' => 'Molecule contract', 'dimensions' => 128]);
        self::assertSame('gemini-embedding-2', $result['model']);
        self::assertCount(1, $result['embeddings']);
        self::assertCount(128, $result['embeddings'][0]);
        self::assertGreaterThan(0, array_sum(array_map(static fn ($n) => $n * $n, $result['embeddings'][0])));
    }
}
