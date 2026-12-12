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

    /** @param (Closure(): Redis)|null $connect
     * @param array{visibilityTimeoutSeconds?:int,maxReceiveCount?:int,redeliveryDelaySeconds?:int,handlerFailureRedeliveryDelaySeconds?:int} $options */
    public function __construct(private readonly ?Closure $connect = null, private readonly array $options = []) {}

    public function queue(string $name): Queue
    {
        return $this->createQueue($name);
    }

    /** @param array{fifo?:bool,messageRetentionSeconds?:int,visibilityTimeout?:int,deadLetterQueue?:array{name:string,maxReceiveCount?:int}} $options */
    public function createQueue(string $name, array $options = []): Queue
    {
        if ($this->connect !== null) {
            $this->client ??= ($this->connect)();
        }

        return $this->queues[$name] ??= new Queue($name, $this->client, $options + $this->options, $this->queue(...));
    }

    /** @return list<string> */
    public function listQueues(): array
    {
        return array_keys($this->queues);
    }

    public function deleteQueue(string $name): void
    {
        if (! isset($this->queues[$name])) {
            return;
        }
        $this->queue($name)->stop();
        $this->queue($name)->purge();
        unset($this->queues[$name]);
    }

    public function close(): void
    {
        foreach ($this->queues as $queue) {
            $queue->stop();
        }
        $this->client?->close();
        $this->client = null;
        $this->queues = [];
    }
}
