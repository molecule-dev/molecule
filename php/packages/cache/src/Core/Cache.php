<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Cache extends Service
{
    protected function category(): string
    {
        return 'cache';
    }

    protected function missing(): string
    {
        return 'Cache provider not configured. Call setProvider() first.';
    }

    public function get(string $key): mixed
    {
        return $this->forward('get', $key);
    }

    /** @param array{ttl?:int,tags?:list<string>} $options */
    public function set(string $key, mixed $value, array $options = []): void
    {
        $this->forward('set', $key, $value, $options);
    }

    public function has(string $key): bool
    {
        return $this->forward('has', $key);
    }

    public function del(string $key): bool
    {
        return $this->forward('delete', $key);
    }

    /** @param array{ttl?:int,tags?:list<string>} $options */
    public function getOrSet(string $key, callable $factory, array $options = []): mixed
    {
        $provider = $this->getProvider();
        if (is_callable([$provider, 'getOrSet'])) {
            return $provider->getOrSet($key, $factory, $options);
        }
        $cached = $this->get($key);
        if ($cached !== null || $this->has($key)) {
            return $cached;
        }
        $value = $factory();
        $this->set($key, $value, $options);

        return $value;
    }
}
