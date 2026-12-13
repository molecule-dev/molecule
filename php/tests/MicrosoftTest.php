<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\MicrosoftOAuth;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class MicrosoftTest extends TestCase
{
    public function test_entra(): void
    {
        $node = new Process(['node', __DIR__.'/published/microsoft.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $stack = HandlerStack::create(new MockHandler(array_map(fn ($r) => new Response($r[0], [], json_encode($r[1], JSON_THROW_ON_ERROR)), $ref['replies'])));
        $history = [];
        $stack->push(Middleware::history($history));
        $provider = new MicrosoftOAuth(new Client(['handler' => $stack]), $ref['config']);
        self::assertSame($ref['url'], $provider->getAuthorizeUrl($ref['options']));
        foreach (['code', 'rejected'] as $i => $code) {
            self::assertEquals($ref['results'][$i], $provider->verify($code, 'pkce', $ref['options']['redirectUri']));
        }
        self::assertFalse($ref['results'][0]['emailVerified']);
        self::assertNull($ref['results'][1]);
        self::assertEquals($ref['refresh'], $provider->refreshAccessToken('refresh'));
        foreach ($ref['issuers'] as [$authority,$tenant,$expected]) {
            self::assertSame($expected, MicrosoftOAuth::allowedIssuers($authority, $tenant));
        }
        self::assertCount(11, $ref['tokens']);
        self::assertSame('123', $ref['tokens'][0]['result']['sub']);
        foreach ($ref['tokens'] as $i => $row) {
            if ($i === 0) {
                self::assertEquals($row['result'], $provider->verifyIdToken($row['token']));
            } else {
                self::assertArrayHasKey('error', $row);
                try {
                    $provider->verifyIdToken($row['token']);
                    self::fail('Invalid ID token accepted');
                } catch (RuntimeException $e) {
                    self::assertSame($row['error'], $e->getMessage());
                }
            }
        }
        self::assertIsArray($history);
        self::assertCount(6, $ref['requests']);
        self::assertCount(6, $history);
        foreach ($history as $i => $event) {
            $request = $event['request'];
            $expected = $ref['requests'][$i];
            self::assertSame($expected['url'], (string) $request->getUri());
            self::assertSame($expected['body'], (string) $request->getBody());
            self::assertSame($expected['bearer'], $request->getHeaderLine('authorization'));
            self::assertSame('error', $expected['redirect']);
            self::assertFalse($event['options']['allow_redirects']);
            self::assertSame($expected['timeout'], $event['options']['timeout'] * 1000);
        }
    }
}
