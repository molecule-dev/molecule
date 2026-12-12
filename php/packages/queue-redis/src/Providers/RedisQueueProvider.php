<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Redis;

final class RedisQueueProvider
{
    /** @var array<string,RedisQueue> */
    private array $queues = [];

    private ?Redis $client = null;

    /** @param Closure():Redis $connect */
    public function __construct(private readonly Closure $connect, private readonly string $prefix = 'molecule:queue:') {}

    private function connection(): Redis
    {
        return $this->client ??= ($this->connect)();
    }

    public function ping(): void
    {
        if (! $this->connection()->ping()) {
            throw new \RuntimeException('Redis ping failed.');
        }
    }

    public function queue(string $name): RedisQueue
    {
        if ($name === '' || str_contains($name, ':')) {
            throw new \InvalidArgumentException('Queue name cannot contain :');
        }

        return $this->queues[$name] ??= new RedisQueue($this->connection(), $name, $this->prefix);
    }

    /** @param array<string,mixed> $options */
    public function createQueue(string $name, array $options = []): RedisQueue
    {
        return $this->queue($name);
    }

    /** @return list<string> */
    public function listQueues(): array
    {
        return array_map('strval', array_keys($this->queues));
    }

    public function deleteQueue(string $name): void
    {
        $this->queue($name)->destroy();
        unset($this->queues[$name]);
    }

    public function close(): void
    {
        foreach ($this->queues as $queue) {
            $queue->stop();
        }
        $this->queues = [];
        $this->client?->close();
        $this->client = null;
    }
}
