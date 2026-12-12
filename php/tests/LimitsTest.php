<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Core\RateLimit;
use Molecule\Providers\Connections;
use Molecule\Providers\MemoryRateLimit;
use Molecule\Providers\RedisRateLimit;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Process\Process;

final class LimitsTest extends TestCase
{
    public function test_memory(): void
    {
        $this->compare(false);
        $this->compare(false, true);
    }

    public function test_redis(): void
    {
        if (! getenv('REDIS_URL')) {
            self::markTestSkipped('Live Redis requires REDIS_URL');
        }
        $this->compare(true);
    }

    private function compare(bool $redis, bool $current = false): void
    {
        $prefix = 'php-limit-'.bin2hex(random_bytes(8)).':';
        $node = new Process(['node', __DIR__.'/published/limits.mjs']);
        $node->setInput(json_encode(compact('prefix', 'redis'), JSON_THROW_ON_ERROR))->setTimeout(15)->mustRun();
        $time = 1700000000000;
        $clock = static function () use (&$time): int {
            return $time;
        };
        $rate = new RateLimit(new Bonds);
        $results = [$rate->hasProvider()];
        try {
            $rate->getProvider();
            self::fail('Missing provider');
        } catch (\LogicException $e) {
            $results[] = $e->getMessage();
        }
        $provider = $redis ? new RedisRateLimit(Connections::redis(...), $prefix, clock: $clock) : new MemoryRateLimit($clock, legacyWindows: ! $current);
        $rate->setProvider($provider);
        array_push($results, $rate->hasProvider(), $rate->getProvider() === $provider);
        $rate->configure(['windowMs' => 2100, 'max' => 3, 'keyPrefix' => 'demo']);
        $ops = [
            fn () => $rate->check('a'),
            fn () => $rate->consume('a', 2),
            fn () => $rate->consume('a', 2),
            fn () => $rate->consume('a'),
            fn () => $rate->check('a'),
            function () use ($rate) {
                $rate->refund('a', 2);

                return null;
            },
            fn () => $rate->getRemaining('a'),
            fn () => $rate->consume('a', 3, ['max' => 8]),
            fn () => $rate->consume('b', 1, ['max' => 0]),
            fn () => $rate->consume('a', 0),
            fn () => $rate->consume('a', 1.2),
            function () use ($rate) {
                $rate->refund('a', 1.5);

                return null;
            },
            function () use ($rate) {
                $rate->configure(['max' => -1]);

                return null;
            },
            fn () => $rate->consume('b', 1, ['windowMs' => 0]),
            function () use ($rate) {
                $rate->reset('b');

                return null;
            },
            fn () => $rate->consume('b', 2),
            fn () => $rate->check('a'),
        ];
        if ($redis) {
            $ops[] = fn () => $rate->consume('c', 1001, ['max' => 2000]);
        }
        foreach ($ops as $op) {
            try {
                $results[] = $op();
            } catch (\RangeException $e) {
                $results[] = $e->getMessage();
            }
            $time += 100;
        }
        $time += 3000;
        $results[] = $rate->getRemaining('b');
        $middleware = $rate->createRateLimitMiddleware(['max' => 1, 'windowMs' => 2100, 'keyPrefix' => 'web:', 'skipFailedRequests' => true]);
        foreach ([500, 200, 200] as $code) {
            $response = $middleware(Request::create('/'), static fn () => new Response('', $code));
            $headers = [];
            foreach (['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Retry-After'] as $name) {
                if ($response->headers->has($name)) {
                    $headers[$name] = $response->headers->get($name);
                }
            }
            $results[] = [$response->getStatusCode(), $headers, $response->getContent() ? json_decode($response->getContent(), true, flags: JSON_THROW_ON_ERROR) : null];
        }
        foreach (['a', 'b', 'web:127.0.0.1'] as $key) {
            $rate->reset($key);
        }
        $expected = $current ? (string) file_get_contents(__DIR__.'/../data/memory-window.json') : $node->getOutput();
        self::assertSame(json_decode($expected, true, flags: JSON_THROW_ON_ERROR), $results);
    }
}
