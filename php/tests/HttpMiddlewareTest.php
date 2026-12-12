<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Request;
use Molecule\Middleware\ExpressCookies;
use Molecule\Middleware\ExpressCors;
use Molecule\Middleware\HonoCookies;
use Molecule\Middleware\HonoCors;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Process\Process;

final class HttpMiddlewareTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/http-middleware.mjs']);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$kind];
    }

    public function test_express_cookies(): void
    {
        $this->cookies('express');
    }

    public function test_hono_cookies(): void
    {
        $this->cookies('hono');
    }

    public function test_express_cors(): void
    {
        $this->cors('express');
    }

    public function test_hono_cors(): void
    {
        $this->cors('hono');
    }

    private function cookies(string $kind): void
    {
        $ref = $this->reference($kind);
        $api = $kind === 'express' ? new ExpressCookies : new HonoCookies;
        if ($api instanceof HonoCookies) {
            self::assertSame($ref['line'], $api->serializeCookie('example', 'j:{"role":"test"}', $ref['options'], 'previous', 1769904000000));
        }
        $handler = $api->cookieParserFactory(['current', 'previous']);
        foreach ($ref['cookies'] as $case) {
            $req = Request::create('/');
            $req->headers->set('cookie', $case['header']);
            self::assertTrue($handler($req, null, static fn () => true));
            self::assertSame($case['cookies'], $req->cookies->all());
            self::assertSame($case['signed'], $req->attributes->get('signedCookies'));
        }
        $this->expectException(\InvalidArgumentException::class);
        $this->expectExceptionMessage($ref['invalid']);
        $api->cookieParserFactory(['']);
    }

    private function cors(string $kind): void
    {
        $api = $kind === 'express' ? new ExpressCors : new HonoCors;
        foreach ($this->reference($kind)['cors'] as $case) {
            $req = Request::create('/', $case['method']);
            $req->headers->set('origin', $case['origin']);
            $req->headers->set('access-control-request-headers', 'Content-Type');
            $res = new Response;
            $called = false;
            try {
                $handler = $api->corsFactory($case['options']);
                $handler($req, $res, static function () use (&$called) {
                    $called = true;
                });
                self::assertArrayNotHasKey('error', $case);
            } catch (\InvalidArgumentException $error) {
                self::assertSame($case['error'] ?? null, $error->getMessage());
            }
            self::assertSame($case['next'], $called);
            self::assertSame($case['status'] ?? 200, $res->getStatusCode());
            $headers = [];
            foreach ($res->headers->all() as $name => $values) {
                if (! in_array($name, ['date', 'cache-control'], true)) {
                    $headers[$name] = implode(', ', $values);
                }
            }
            ksort($headers);
            ksort($case['headers']);
            self::assertSame($case['headers'], $headers);
        }
    }
}
