<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\OAuthClient;
use Molecule\Providers\GenericOAuth;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class GenericOAuthTest extends TestCase
{
    public function test_generic(): void
    {
        $node = new Process(['node', __DIR__.'/published/oauth-client.mjs']);
        $data = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $config = $data['config'];
        $options = $data['options'];
        foreach ($data['result'] as $c) {
            $stack = HandlerStack::create(new MockHandler(array_map(fn ($r) => new Response($r[0], ['content-type' => $r[1]], $r[2]), $data['replies'])));
            $history = [];
            $stack->push(Middleware::history($history));
            $p = new OAuthClient(new Bonds);
            $p->setProvider(new GenericOAuth(new Client(['handler' => $stack]), clientAuthMethod: $c['method'], nowMs: fn () => $data['clock']));
            self::assertSame($c['url'], $p->getAuthorizationUrl($config, $options));
            $token = $p->getToken($config, 'x + y', $options);
            self::assertEquals($c['token'], $token);
            $refreshed = $p->refreshToken($config, 'refresh');
            self::assertEquals($c['refreshed'], $refreshed);
            self::assertSame($c['data'], (array) $p->request($token, $c['resource'], ['method' => 'POST', 'body' => ['value' => 'case']]));
            self::assertSame($c['text'], $p->request($refreshed, $c['resource']));
            $p->revokeToken($config, 'refresh');
            $errors = [];
            for ($i = 0; $i < 5; $i++) {
                try {
                    $p->getToken($config, 'bad');
                    self::fail('Failed token exchange accepted');
                } catch (\RuntimeException $e) {
                    $errors[] = $e->getMessage();
                }
            }
            foreach (['bad', 'file:///file', 'https://user@example.test/'] as $invalid) {
                try {
                    $p->getAuthorizationUrl(['authorizationUrl' => $invalid] + $config);
                    self::fail('Invalid endpoint accepted');
                } catch (\RuntimeException $e) {
                    $errors[] = $e->getMessage();
                }
            }
            self::assertSame($c['errors'], $errors);
            self::assertIsArray($history);
            self::assertCount(count($c['requests']), $history);
            foreach ($history as $i => $event) {
                $r = $event['request'];
                self::assertSame($c['requests'][$i], [(string) $r->getUri(), $r->getMethod(), (string) $r->getBody(), $r->getHeader('Authorization')[0] ?? null, $event['options']['allow_redirects'] ? 'follow' : 'manual']);
            }
        }
    }
}
