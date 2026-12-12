<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Request;
use GuzzleHttp\Psr7\Response;
use Molecule\AI\Anthropic;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class AnthropicTest extends TestCase
{
    public function test_published_chat_protocol(): void
    {
        $node = new Process(['node', __DIR__.'/published/anthropic.mjs'], null, ['ANTHROPIC_API_KEY' => false, 'ANTHROPIC_BASE_URL' => false]);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(2, $cases);
        foreach ($cases as $case) {
            $history = [];
            $stack = HandlerStack::create(new MockHandler([new Response(200, ['request-id' => 'trace'], $case['result'])]));
            $stack->push(Middleware::history($history));
            $provider = new Anthropic(new Client(['handler' => $stack]), 'fixture-only', 'https://adapter.invalid');
            $events = iterator_to_array($provider->chat($case['params']), false);
            self::assertIsArray($history);
            self::assertCount(1, $history);
            $request = $history[0]['request'];
            self::assertSame('https://adapter.invalid/v1/messages', (string) $request->getUri());
            self::assertEquals($case['request']['body'], json_decode((string) $request->getBody(), true, flags: JSON_THROW_ON_ERROR));
            foreach ($case['request']['headers'] as $name => $value) {
                self::assertSame($value, $request->getHeaderLine($name));
            }
            self::assertSame($case['events'], json_decode(json_encode($events, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
        }
    }

    public function test_published_failures(): void
    {
        $node = new Process(['node', __DIR__.'/published/anthropic-failures.mjs'], null, ['ANTHROPIC_API_KEY' => false, 'ANTHROPIC_BASE_URL' => false]);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(20, $cases);
        foreach ($cases as $case) {
            $mock = new MockHandler;
            for ($i = 0; $i < $case['attempts']; $i++) {
                $headers = isset($case['after']) ? ['retry-after' => $case['after']] : [];
                if (! $case['status']) {
                    $mock->append(new ConnectException('disconnected', new Request('POST', 'https://adapter.invalid')));
                } elseif ($case['success'] && $i > 0) {
                    $mock->append(new Response(200, [], '{}'));
                } else {
                    $mock->append(new Response($case['status'], $headers, $case['body']));
                }
            }
            $notices = $sleeps = [];
            $provider = new Anthropic(new Client(['handler' => $mock]), 'fixture-only', 'https://adapter.invalid',
                onRateLimit: static function (array $notice) use (&$notices): void {
                    $notices[] = $notice;
                },
                sleep: static function (int $delay) use (&$sleeps): void {
                    $sleeps[] = $delay;
                },
                jitter: static fn () => 0);
            $events = iterator_to_array($provider->chat($case['params']), false);
            self::assertCount(0, $mock);
            self::assertSame($case['notices'], $notices);
            self::assertSame(array_column(array_filter($case['notices'], static fn (array $n) => $n['willRetry']), 'retryInMs'), $sleeps);
            self::assertSame($case['events'], json_decode(json_encode($events, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
        }
    }
}
