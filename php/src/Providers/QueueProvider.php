<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Redis;

final class QueueProvider
{
    /** @var array<string,Queue> */
    private array $queues = [];

    private ?Redis $client = null;

    /** @param (Closure(): Redis)|null $connect */
    public function __construct(private readonly ?Closure $connect = null) {}

    public function queue(string $name): Queue
    {
        if ($this->connect !== null) {
            $this->client ??= ($this->connect)();
        }

        return $this->queues[$name] ??= new Queue($name, $this->client);
    }

    /** @return list<string> */
    public function listQueues(): array
    {
        return array_keys($this->queues);
    }

    public function deleteQueue(string $name): void
    {
        $this->queue($name)->purge();
        unset($this->queues[$name]);
    }

    public function close(): void
    {
        $this->client?->close();
        $this->client = null;
        $this->queues = [];
    }
}
