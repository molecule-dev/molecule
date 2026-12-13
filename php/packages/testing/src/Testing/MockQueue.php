<?php

declare(strict_types=1);

namespace Molecule\Testing;

/**
 * In-memory mock QueueProvider matching `@molecule/api-testing`'s `createMockQueue`.
 */
final class MockQueue
{
    /** @var array<string,MockQueueInstance> */
    public array $queues = [];

    public function reset(): void
    {
        $this->queues = [];
    }

    public function queue(string $name): MockQueueInstance
    {
        return $this->queues[$name] ??= new MockQueueInstance($name);
    }

    /** @return list<string> */
    public function listQueues(): array
    {
        return array_map('strval', array_keys($this->queues));
    }

    public function createQueue(string $name): MockQueueInstance
    {
        return $this->queue($name);
    }

    public function deleteQueue(string $name): void
    {
        unset($this->queues[$name]);
    }

    public function close(): void {}
}
