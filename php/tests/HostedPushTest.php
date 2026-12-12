<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Core\HostedServiceError;
use Molecule\Providers\HostedPush;
use Molecule\Providers\PushServiceError;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class HostedPushTest extends TestCase
{
    public function test_hosted_push(): void
    {
        $node = new Process(['node', __DIR__.'/published/hosted-push.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(22, $ref['cases']);
        $responses = new MockHandler;
        foreach ($ref['responses'] as [$status,$body]) {
            $responses->append(new Response($status, ['Content-Type' => 'application/json'], is_string($body) ? $body : json_encode($body, JSON_THROW_ON_ERROR)));
        }
        $history = [];
        $stack = HandlerStack::create($responses);
        $stack->push(Middleware::history($history));
        $provider = new HostedPush(['apiKey' => 'demo', 'servicesUrl' => 'https://example.test/'], new Client(['handler' => $stack]));
        foreach ($ref['cases'] as $i => $case) {
            $method = $case['method'];
            try {
                $result = $provider->$method(...$case['args']);
            } catch (PushServiceError|HostedServiceError $error) {
                self::assertSame($case['error'] ?? null, [$error->getMessage(), $error->getCode(), $error->errorKey ?? null, $error->headers ?? null, $error->body ?? null], "status $i");

                continue;
            }
            self::assertArrayHasKey('result', $case);
            self::assertSame($case['result'], $result, "result $i");
        }
        self::assertIsArray($history);
        self::assertCount(11, $history);
        foreach ($history as $i => $entry) {
            $request = $entry['request'];
            [$url,$method,$auth,$body] = $ref['calls'][$i];
            self::assertSame([$url, $method, $auth], [(string) $request->getUri(), $request->getMethod(), $request->getHeaderLine('Authorization')]);
            self::assertEquals(json_decode($body, flags: JSON_THROW_ON_ERROR), json_decode((string) $request->getBody(), flags: JSON_THROW_ON_ERROR));
        }
    }
}
