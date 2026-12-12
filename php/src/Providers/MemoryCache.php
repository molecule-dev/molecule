<?php

declare(strict_types=1);

namespace Molecule\Providers;

final class MemoryCache
{
    /** @var array<string,array{value:mixed,tags:list<string>,expires:?float}> */
    private array $entries = [];

    /** @var array<string,array<string,true>> */
    private array $tags = [];

    private float $lastCleanup;

    public function __construct(private readonly int $maxSize = 1000, private readonly ?int $defaultTtl = null, private readonly int $cleanupInterval = 60000)
    {
        $this->lastCleanup = microtime(true);
    }

    public function has(string $key): bool
    {
        $entry = $this->entries[$key] ?? null;
        if (! $entry) {
            return false;
        }
        if ($entry['expires'] !== null && $entry['expires'] <= microtime(true)) {
            $this->delete($key);

            return false;
        }

        return true;
    }

    public function get(string $key): mixed
    {
        if (! $this->has($key)) {
            return null;
        }
        $entry = $this->entries[$key];
        unset($this->entries[$key]);
        $this->entries[$key] = $entry;

        return $entry['value'];
    }

    /** @param array{ttl?:int,tags?:list<string>} $options */
    public function set(string $key, mixed $value, array $options = []): void
    {
        $now = microtime(true);
        if ($this->cleanupInterval > 0 && ($now - $this->lastCleanup) * 1000 >= $this->cleanupInterval) {
            foreach (array_keys($this->entries) as $existing) {
                $this->has((string) $existing);
            }
            $this->lastCleanup = $now;
        }
        $this->delete($key);
        if (count($this->entries) >= $this->maxSize && $this->entries) {
            $this->delete((string) array_key_first($this->entries));
        }
        $ttl = $options['ttl'] ?? $this->defaultTtl;
        $tags = $options['tags'] ?? [];
        $this->entries[$key] = ['value' => $value, 'tags' => $tags, 'expires' => $ttl ? $now + $ttl : null];
        foreach ($tags as $tag) {
            $this->tags[$tag][$key] = true;
        }
    }

    public function delete(string $key): bool
    {
        if (! isset($this->entries[$key])) {
            return false;
        }
        foreach ($this->entries[$key]['tags'] as $tag) {
            unset($this->tags[$tag][$key]);
            if (empty($this->tags[$tag])) {
                unset($this->tags[$tag]);
            }
        }
        unset($this->entries[$key]);

        return true;
    }

    public function invalidateTag(string $tag): void
    {
        foreach (array_keys($this->tags[$tag] ?? []) as $key) {
            $this->delete((string) $key);
        }
    }

    /** @param list<array{string,mixed}> $entries
     * @param array{ttl?:int,tags?:list<string>} $options */
    public function setMany(array $entries, array $options = []): void
    {
        foreach ($entries as [$key,$value]) {
            $this->set($key, $value, $options);
        }
    }

    /** @param list<string> $keys
     * @return array<string,mixed> */
    public function getMany(array $keys): array
    {
        $result = [];
        foreach ($keys as $key) {
            if ($this->has($key)) {
                $result[$key] = $this->get($key);
            }
        }

        return $result;
    }

    /** @param list<string> $keys */
    public function deleteMany(array $keys): int
    {
        return count(array_filter($keys, $this->delete(...)));
    }

    /** @param array{ttl?:int,tags?:list<string>} $options */
    public function getOrSet(string $key, callable $factory, array $options = []): mixed
    {
        if ($this->has($key)) {
            return $this->get($key);
        }
        $value = $factory();
        $this->set($key, $value, $options);

        return $value;
    }

    public function clear(): void
    {
        $this->entries = $this->tags = [];
    }

    public function close(): void
    {
        $this->clear();
    }
}
