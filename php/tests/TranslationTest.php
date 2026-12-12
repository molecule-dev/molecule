<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\DeepLTranslation;
use Molecule\Providers\GoogleTranslation;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class TranslationTest extends TestCase
{
    public function test_google(): void
    {
        $this->compare('google');
    }

    public function test_deepl(): void
    {
        $this->compare('deepl');
    }

    private function compare(string $name): void
    {
        $node = new Process(['node', __DIR__.'/published/translation.mjs', $name]);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $stack = HandlerStack::create(new MockHandler(array_map(static fn ($r) => new Response($r['status'], ['retry-after' => '0'], json_encode($r['data'], JSON_THROW_ON_ERROR)), $ref['replies'])));
        $history = [];
        $stack->push(Middleware::history($history));
        $client = new Client(['handler' => $stack]);
        $provider = $name === 'google' ? new GoogleTranslation($ref['config'], $client) : new DeepLTranslation($ref['config'], $client);
        self::assertSame($name, $provider->name);
        self::assertCount(9, $ref['cases']);
        foreach ($ref['cases'] as $case) {
            try {
                $result = $provider->{$case['method']}(...$case['args']);
                self::assertArrayHasKey('result', $case);
                if ($name === 'google' && $case['method'] === 'getUsage') {
                    self::assertNull($case['result']['characterLimit']);
                    $case['result']['characterLimit'] = INF;
                }
                self::assertSame($case['result'], $result);
            } catch (RuntimeException $e) {
                self::assertSame($case['error'], $e->getMessage());
                self::assertSame($case['status'], $e->getCode());
            }
        }
        self::assertIsArray($history);
        self::assertCount($name === 'google' ? 10 : 11, $history);
        foreach ($history as $i => $item) {
            $request = $item['request'];
            $wanted = $ref['requests'][$i];
            self::assertSame($wanted['url'], (string) $request->getUri());
            self::assertSame($wanted['method'], $request->getMethod());
            self::assertSame($wanted['body'], json_decode((string) $request->getBody(), true));
            self::assertFalse($item['options']['allow_redirects']);
            foreach ($wanted['headers'] as $header => $value) {
                self::assertSame($value, $request->getHeaderLine($header));
            }
        }
    }
}
