<?php

declare(strict_types=1);

namespace Molecule\Testing;

/**
 * In-memory mock cache provider matching `@molecule/api-testing`'s `createMockCache`.
 */
final class MockCache
{
    /** @var array<string,array{value:mixed,tags:list<string>}> */
    public array $store = [];

    /** @var array<string,array<string,true>> */
    private array $tagIndex = [];

    public function reset(): void
    {
        $this->store = [];
        $this->tagIndex = [];
    }

    public function get(string $key): mixed
    {
        return $this->store[$key]['value'] ?? null;
    }

    /** @param array{tags?:list<string>,ttl?:int}|null $options */
    public function set(string $key, mixed $value, ?array $options = null): void
    {
        $tags = $options['tags'] ?? [];
        $this->store[$key] = ['value' => $value, 'tags' => $tags];
        foreach ($tags as $tag) {
            $this->tagIndex[$tag][$key] = true;
        }
    }

    public function delete(string $key): bool
    {
        $existed = array_key_exists($key, $this->store);
        unset($this->store[$key]);

        return $existed;
    }

    public function has(string $key): bool
    {
        return array_key_exists($key, $this->store);
    }

    /**
     * @param  list<string>  $keys
     * @return array<string,mixed>
     */
    public function getMany(array $keys): array
    {
        $results = [];
        foreach ($keys as $key) {
            if (array_key_exists($key, $this->store)) {
                $results[$key] = $this->store[$key]['value'];
            }
        }

        return $results;
    }

    /**
     * @param  list<array{0:string,1:mixed}>  $entries
     * @param  array{tags?:list<string>,ttl?:int}|null  $options
     */
    public function setMany(array $entries, ?array $options = null): void
    {
        foreach ($entries as [$key, $value]) {
            $this->set($key, $value, $options);
        }
    }

    /** @param list<string> $keys */
    public function deleteMany(array $keys): int
    {
        $count = 0;
        foreach ($keys as $key) {
            if ($this->delete($key)) {
                $count++;
            }
        }

        return $count;
    }

    public function invalidateTag(string $tag): void
    {
        if (! isset($this->tagIndex[$tag])) {
            return;
        }
        foreach (array_keys($this->tagIndex[$tag]) as $key) {
            unset($this->store[(string) $key]);
        }
        unset($this->tagIndex[$tag]);
    }

    public function clear(): void
    {
        $this->reset();
    }

    public function close(): void {}

    /**
     * @param  array{tags?:list<string>,ttl?:int}|null  $options
     */
    public function getOrSet(string $key, callable $factory, ?array $options = null): mixed
    {
        if (array_key_exists($key, $this->store) && $this->store[$key]['value'] !== null) {
            return $this->store[$key]['value'];
        }
        $value = $factory();
        $this->set($key, $value, $options);

        return $value;
    }
}
