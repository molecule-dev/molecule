<?php

declare(strict_types=1);

namespace Molecule\Tests;

use LogicException;
use Molecule\Bonds;
use Molecule\Core\Cache;
use Molecule\Providers\MemoryCache;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class CacheTest extends TestCase
{
    public function test_cache_contract(): void
    {
        $cache = new Cache(new Bonds);
        $out = [$cache->hasProvider()];
        try {
            $cache->getProvider();
        } catch (LogicException $error) {
            $out[] = $error->getMessage();
        }
        $provider = new MemoryCache(3, cleanupInterval: 0);
        $cache->setProvider($provider);
        array_push($out, $cache->hasProvider(), $cache->getProvider() === $provider);
        $provider->setMany([['a', 1], ['b', false], ['c', null]], ['tags' => ['one', 'two']]);
        $out[] = $cache->get('a');
        $cache->set('d', 4);
        array_push($out, $cache->has('b'), $cache->getOrSet('c', fn () => 7));
        $cache->set('a', 2, ['tags' => ['two']]);
        $provider->invalidateTag('one');
        $out[] = $provider->getMany(['a', 'b', 'c', 'd']);
        $provider->invalidateTag('two');
        array_push($out, $cache->has('a'), $cache->del('d'), $cache->del('d'));
        $cache->set('expired', true, ['ttl' => -1]);
        array_push($out, $cache->has('expired'), $cache->getOrSet('expired', fn () => 8), $cache->getOrSet('expired', fn () => 9));
        $out[] = $provider->deleteMany(['expired', 'expired', 'missing']);
        $cache->set('clear', 1);
        $provider->clear();
        $out[] = $cache->has('clear');
        $cache->set('close', 1);
        $provider->close();
        $out[] = $cache->has('close');
        $cache->setProvider(new class
        {
            /** @var array<string,mixed> */
            private array $values = [];

            public function get(string $key): mixed
            {
                return $this->values[$key] ?? null;
            }

            public function has(string $key): bool
            {
                return array_key_exists($key, $this->values);
            }

            public function set(string $key, mixed $value): void
            {
                $this->values[$key] = $value;
            }
        });
        array_push($out, $cache->getOrSet('new', fn () => 3), $cache->getOrSet('new', fn () => 4));
        $node = new Process(['node', __DIR__.'/published/cache.mjs']);
        self::assertSame(json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR), $out);
    }
}
