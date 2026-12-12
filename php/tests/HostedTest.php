<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Core\HostedServiceError;
use Molecule\Providers\HostedDecisions;
use Molecule\Providers\HostedImages;
use Molecule\Providers\HostedSpeech;
use Molecule\Providers\HostedSummary;
use Molecule\Providers\HostedWebSearch;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class HostedTest extends TestCase
{
    public function test_summary(): void
    {
        $this->compare('ai-summarization', 18);
    }

    public function test_search(): void
    {
        $this->compare('web-search', 10);
    }

    public function test_decisions(): void
    {
        $this->compare('ai-decisions', 11);
    }

    public function test_speech(): void
    {
        $this->compare('ai-speech', 11);
    }

    public function test_images(): void
    {
        $this->compare('ai-image-generation', 16);
    }

    private function compare(string $name, int $count): void
    {
        $node = new Process(['node', __DIR__.'/published/hosted.mjs']);
        $spec = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
        self::assertCount($count, $spec['cases']);
        foreach ($spec['cases'] as $case) {
            $mock = new MockHandler;
            $client = new Client(['handler' => $mock]);
            $provider = match ($name) {
                'ai-summarization' => new HostedSummary($spec['config'], $client),
                'web-search' => new HostedWebSearch($spec['config'], $client),
                'ai-decisions' => new HostedDecisions($spec['config'], $client),
                'ai-speech' => new HostedSpeech($spec['config'], $client),
                'ai-image-generation' => new HostedImages($spec['config'], $client),
                default => throw new \LogicException('Unknown service'),
            };
            $method = $case['method'];
            $args = $case['args'];
            if ($method === 'transcribe') {
                $args[0]['audio'] = $args[0]['audio'] === 'oversize' ? str_repeat('x', 12582913) : base64_decode($args[0]['audio']);
            }
            if (isset($case['url'])) {
                $mock->append(new Response($case['status'], ['Retry-After' => '2.4'], json_encode($case['data'], JSON_THROW_ON_ERROR)));
            }
            try {
                $result = $provider->$method(...$args);
                if ($method === 'synthesize') {
                    $result['audio'] = base64_encode($result['audio']);
                }
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], $result);
            } catch (HostedServiceError $e) {
                self::assertSame($case['error'], $e->getMessage());
                self::assertSame($case['code'], $e->status);
                self::assertSame($case['retry'] ?? null, $e->retryAfterSeconds);
                self::assertSame($case['key'] ?? null, $e->errorKey);
            }
            $request = $mock->getLastRequest();
            if (! isset($case['url'])) {
                self::assertNull($request);

                continue;
            }
            self::assertNotNull($request);
            self::assertSame('POST', $request->getMethod());
            self::assertSame($case['url'], (string) $request->getUri());
            self::assertSame($case['authorization'], $request->getHeaderLine('Authorization'));
            self::assertSame($case['body'], json_decode((string) $request->getBody(), true, flags: JSON_THROW_ON_ERROR));
        }
    }
}
