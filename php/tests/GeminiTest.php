<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Core\EmbeddingError;
use Molecule\Providers\GeminiEmbeddings;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class GeminiTest extends TestCase
{
    private string $mode = '';

    public function test_gemini(): void
    {
        $node = new Process(['node', __DIR__.'/published/gemini.mjs']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(26, $ref['cases']);
        $mock = new MockHandler;
        $stack = HandlerStack::create($mock);
        $history = [];
        $stack->push(Middleware::history($history));
        $provider = new GeminiEmbeddings($ref['config'], new Client(['handler' => $stack]));
        self::assertSame($ref['modalities'], $provider->modalities);
        $attempt = 0;
        $reply = function ($request) use (&$attempt) {
            $mode = $this->mode;
            $body = json_decode((string) $request->getBody(), true, flags: JSON_THROW_ON_ERROR);
            $status = $mode === 'retry' && $attempt++ === 0 ? 429 : ($mode === 'bad' ? 403 : 200);
            $rows = [];
            foreach ($body['requests'] as $i => $_) {
                $rows[] = ['values' => $mode === 'vector' ? [null] : [$i + 1, -0.5]];
            }
            $result = $status !== 200 ? ['error' => ['message' => 'confidential', 'status' => 'PERMISSION_DENIED']] : ['embeddings' => $mode === 'count' ? [] : $rows, 'usageMetadata' => ['promptTokenCount' => 3]];

            return new Response($status, ['retry-after' => '0'], json_encode($result, JSON_THROW_ON_ERROR));
        };
        foreach ($ref['requests'] as $_) {
            $mock->append($reply);
        }
        foreach ($ref['cases'] as $case) {
            $this->mode = $case['action'];
            try {
                $result = $provider->{$case['method']}(...$case['args']);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], $result);
            } catch (EmbeddingError $e) {
                self::assertArrayHasKey('error', $case);
                self::assertSame($case['error'], $e->getMessage());
            }
        }
        self::assertIsArray($history);
        self::assertCount(23, $history);
        foreach ($history as $i => $record) {
            $expected = $ref['requests'][$i];
            $req = $record['request'];
            self::assertSame('POST', $req->getMethod());
            self::assertSame($expected['url'], (string) $req->getUri());
            self::assertSame($expected['body'], json_decode((string) $req->getBody(), true, flags: JSON_THROW_ON_ERROR));
            self::assertSame($expected['key'], $req->getHeaderLine('x-goog-api-key'));
            self::assertSame('manual', $expected['redirect']);
            self::assertFalse($record['options']['allow_redirects']);
            self::assertSame(60, $record['options']['timeout']);
        }
        foreach (['ftp://example.test', 'https://user@example.test', 'https://example.test?bad=1'] as $url) {
            try {
                (new GeminiEmbeddings(['baseUrl' => $url, 'apiKey' => '']))->embedQuery('test');
                self::fail('Unsafe base URL accepted');
            } catch (EmbeddingError $e) {
                self::assertSame('An HTTP(S) base URL without credentials or a query is required', $e->getMessage());
            }
        }
    }
}
