<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use JsonException;
use Memcached;
use Redis;
use RuntimeException;

abstract class Cache
{
    private Redis|Memcached|null $client = null;

    /** @param Closure(): (Redis|Memcached) $connect */
    public function __construct(private readonly Closure $connect, private readonly string $prefix = 'molecule:') {}

    private function connection(): Redis|Memcached
    {
        return $this->client ??= ($this->connect)();
    }

    private function key(string $key): string
    {
        $client = $this->connection();
        if ($client instanceof Redis) {
            return $this->prefix.$key;
        }
        $versionKey = $this->prefix.'__version__';
        $version = $client->get($versionKey);
        if ($version === false) {
            $client->add($versionKey, '1');
            $version = $client->get($versionKey);
        }
        if ($version === false) {
            throw new RuntimeException('Could not read the Memcached namespace.');
        }

        return $this->prefix.'v'.$version.':'.$key;
    }

    private function read(string $key): ?string
    {
        $client = $this->connection();
        $value = $client->get($this->key($key));
        if ($value === false && $client instanceof Memcached && $client->getResultCode() !== Memcached::RES_NOTFOUND) {
            throw new RuntimeException($client->getResultMessage());
        }

        return $value === false ? null : (string) $value;
    }

    public function get(string $key): mixed
    {
        $raw = $this->read($key);
        if ($raw === null) {
            return null;
        }
        try {
            return json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            return $raw;
        }
    }

    public function has(string $key): bool
    {
        return $this->read($key) !== null;
    }

    /** @param array{ttl?:int,tags?:list<string>} $options */
    public function set(string $key, mixed $value, array $options = []): void
    {
        $raw = json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        $ttl = $options['ttl'] ?? 0;
        $client = $this->connection();
        $name = $this->key($key);
        $this->detachTags($key);
        $ok = $client instanceof Redis
            ? ($ttl ? $client->setex($name, $ttl, $raw) : $client->set($name, $raw))
            : $client->set($name, $raw, $ttl > 2592000 ? time() + $ttl : $ttl);
        if (! $ok) {
            throw new RuntimeException('Cache write failed.');
        }
        $tags = $options['tags'] ?? [];
        if (! $tags) {
            return;
        }
        foreach ($tags as $tag) {
            $index = $this->key('_tag:'.$tag);
            if ($client instanceof Redis) {
                $client->sAdd($index, $key);
            } else {
                $line = $name."\n";
                if (! $client->append($index, $line) && ! $client->add($index, $line)) {
                    $client->append($index, $line);
                }
            }
        }
        $reverse = $this->key('_tags:'.$key);
        if ($client instanceof Redis) {
            $encoded = json_encode($tags, JSON_THROW_ON_ERROR);
            $ttl ? $client->setex($reverse, $ttl, $encoded) : $client->set($reverse, $encoded);
        } else {
            $client->set($reverse, implode("\n", $tags)."\n", $ttl > 2592000 ? time() + $ttl : $ttl);
        }
    }

    private function detachTags(string $key): void
    {
        $client = $this->connection();
        $reverse = $this->key('_tags:'.$key);
        $raw = $client->get($reverse);
        if (! is_string($raw)) {
            return;
        }
        if ($client instanceof Redis) {
            foreach (json_decode($raw, true, flags: JSON_THROW_ON_ERROR) as $tag) {
                $client->sRem($this->key('_tag:'.$tag), $key);
            }
            $client->del($reverse);

            return;
        }
        foreach (explode("\n", rtrim($raw, "\n")) as $tag) {
            $index = $this->key('_tag:'.$tag);
            $items = array_diff(explode("\n", (string) $client->get($index)), ['', $this->key($key)]);
            if ($items) {
                $client->set($index, implode("\n", $items)."\n");
            } else {
                $client->delete($index);
            }
        }
        $client->delete($reverse);
    }

    public function invalidateTag(string $tag): void
    {
        $client = $this->connection();
        $index = $this->key('_tag:'.$tag);
        if ($client instanceof Redis) {
            foreach ($client->sMembers($index) as $key) {
                $this->delete($key);
            }
            $client->del($index);

            return;
        }
        $prefix = $this->key('');
        foreach (explode("\n", (string) $client->get($index)) as $member) {
            if (str_starts_with($member, $prefix)) {
                $this->delete(substr($member, strlen($prefix)));
            }
        }
        $client->delete($index);
    }

    public function clear(): void
    {
        $client = $this->connection();
        if ($client instanceof Memcached) {
            $this->key('');
            if ($client->increment($this->prefix.'__version__') === false) {
                throw new RuntimeException('Cache namespace increment failed.');
            }

            return;
        }
        if ($this->prefix === '' || strpbrk($this->prefix, '*?[]\\') !== false) {
            throw new RuntimeException('Cache clear requires a literal, non-empty namespace.');
        }
        $cursor = null;
        do {
            $keys = $client->scan($cursor, $this->prefix.'*', 200);
            if ($keys) {
                $client->unlink($keys);
            }
        } while ($cursor !== 0);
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

    public function delete(string $key): bool
    {
        $client = $this->connection();
        $name = $this->key($key);

        $this->detachTags($key);

        return $client instanceof Redis ? $client->del($name) > 0 : $client->delete($name);
    }

    /** @param list<string> $keys
     * @return array<string,mixed>
     */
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

    /** @param list<array{string,mixed}> $entries
     * @param  array{ttl?:int,tags?:list<string>}  $options
     */
    public function setMany(array $entries, array $options = []): void
    {
        foreach ($entries as [$key,$value]) {
            $this->set($key, $value, $options);
        }
    }

    /** @param list<string> $keys */
    public function deleteMany(array $keys): int
    {
        return count(array_filter($keys, $this->delete(...)));
    }

    public function close(): void
    {
        if ($this->client instanceof Redis) {
            $this->client->close();
        } else {
            $this->client?->quit();
        }
        $this->client = null;
    }
}
