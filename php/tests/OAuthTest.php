<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Core\OAuthProvider;
use Molecule\Providers;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class OAuthTest extends TestCase
{
    public function test_github(): void
    {
        $this->compare('github', Providers\GitHubOAuth::class);
    }

    public function test_gitlab(): void
    {
        $this->compare('gitlab', Providers\GitLabOAuth::class);
    }

    public function test_google(): void
    {
        $this->compare('google', Providers\GoogleOAuth::class);
    }

    public function test_slack(): void
    {
        $this->compare('slack', Providers\SlackOAuth::class);
    }

    public function test_linkedin(): void
    {
        $this->compare('linkedin', Providers\LinkedInOAuth::class);
    }

    public function test_facebook(): void
    {
        $this->compare('facebook', Providers\FacebookOAuth::class);
    }

    public function test_discord(): void
    {
        $this->compare('discord', Providers\DiscordOAuth::class);
    }

    public function test_twitter(): void
    {
        $this->compare('twitter', Providers\TwitterOAuth::class);
    }

    private static function failure(callable $fn): string
    {
        try {
            $fn();
        } catch (\RuntimeException $e) {
            return $e->getMessage();
        }
        self::fail('Invalid OAuth request accepted');
    }

    /** @param class-string<OAuthProvider> $class */
    private function compare(string $provider, string $class): void
    {
        $node = new Process(['node', __DIR__.'/published/oauth.mjs', $provider], null, ['LOG_LEVEL' => 'silent']);
        $c = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $stack = HandlerStack::create(new MockHandler(array_map(fn ($r) => new Response($r[0], [], json_encode($r[1], JSON_THROW_ON_ERROR)), $c['replies'])));
        $history = [];
        $stack->push(Middleware::history($history));
        $http = new Client(['handler' => $stack]);
        $p = new $class($http, $c['config']);
        self::assertSame($provider, $p->serverName);
        self::assertSame($c['url'], $p->getAuthorizeUrl($c['options']));
        self::assertSame($c['stateError'], self::failure(fn () => $p->getAuthorizeUrl(['state' => '  '])));
        $verify = fn () => $p->verify('fixture-code', 'fixture-verifier', $c['options']['redirectUri']);
        foreach ($c['results'] as $result) {
            self::assertEquals($result, $verify());
        }
        foreach ($c['errors'] as $error) {
            self::assertSame($error, self::failure($verify));
        }
        self::assertIsArray($history);
        self::assertCount(count($c['requests']), $history);
        foreach ($history as $i => $event) {
            $r = $event['request'];
            $expected = $c['requests'][$i];
            self::assertSame($expected['url'], (string) $r->getUri());
            self::assertSame($expected['method'], $r->getMethod());
            self::assertSame($expected['body'] ?? '', (string) $r->getBody());
            self::assertSame($expected['authorization'] ?? '', $r->getHeaderLine('Authorization'));
            self::assertSame($expected['timeout'], $event['options']['timeout'] * 1000);
            self::assertSame('error', $expected['redirect']);
            self::assertFalse($event['options']['allow_redirects']);
        }
    }
}
