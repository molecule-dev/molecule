<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\WebPushProvider;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class WebPushTest extends TestCase
{
    /** @param array<string,mixed> $input
     * @return array<mixed> */
    private function reference(array $input = []): array
    {
        $node = new Process(['node', __DIR__.'/published/web-push.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $node->setInput(json_encode((object) $input, JSON_THROW_ON_ERROR));

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_web_push(): void
    {
        $ref = $this->reference();
        $responses = new MockHandler;
        for ($i = 0; $i < 6; $i++) {
            $responses->append(new Response(201, ['X-Demo' => 'ok'], 'sent'));
        }
        $history = [];
        $stack = HandlerStack::create($responses);
        $stack->push(Middleware::history($history));
        $api = new WebPushProvider(new Client(['handler' => $stack]), ['email' => '', 'publicKey' => '', 'privateKey' => '']);
        $keys = $api->generateVapidKeys();
        self::assertSame(65, strlen((string) base64_decode(strtr($keys['publicKey'], '-_', '+/'))));
        self::assertSame(32, strlen((string) base64_decode(strtr($keys['privateKey'], '-_', '+/'))));
        self::assertCount(11, $ref['cases']);
        $emails = [1 => 'test@example.test', 3 => 'mailto:test@example.test', 5 => 'https://example.test'];
        foreach ($ref['cases'] as $i => $case) {
            self::assertIsInt($i);
            if (isset($emails[$i])) {
                $api->configure($ref['keys'] + ['email' => $emails[$i]]);
                self::assertSame($ref['keys']['publicKey'], $api->getPublicKey());
            }
            try {
                $result = $api->send($ref['sub'], $ref['payload'], $case['options'] ?? null);
            } catch (\RuntimeException $e) {
                self::assertSame($case['error'] ?? null, $e->getMessage());

                continue;
            }
            self::assertSame($case['result'], $result);
        }
        self::assertIsArray($history);
        self::assertCount(6, $history);
        $packets = [];
        foreach ($history as $entry) {
            $request = $entry['request'];
            self::assertSame($ref['sub']['endpoint'], (string) $request->getUri());
            self::assertSame('POST', $request->getMethod());
            $packets[] = ['headers' => array_map(static fn ($v) => implode(', ', $v), $request->getHeaders()), 'body' => base64_encode((string) $request->getBody())];
        }
        $decoded = $this->reference(['packets' => $packets, 'privateKey' => $ref['privateKey'], 'auth' => $ref['sub']['keys']['auth']]);
        self::assertSame($ref['packets'], $decoded);
    }
}
