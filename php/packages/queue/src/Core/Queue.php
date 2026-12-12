<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Queue extends Service
{
    protected function category(): string
    {
        return 'queue';
    }

    protected function missing(): string
    {
        return 'Queue provider not configured. Call setProvider() first.';
    }

    public function queue(string $name): QueueHandle
    {
        return $this->forward('queue', $name);
    }

    /** @param array{body:mixed,id?:string,delaySeconds?:int,attributes?:array<string,mixed>,deduplicationId?:string,groupId?:string} $message */
    public function send(string $queueName, array $message): string
    {
        return $this->queue($queueName)->send($message);
    }

    /** @param array{maxMessages?:int,visibilityTimeout?:int,waitTimeSeconds?:int} $options
     * @return list<object> */
    public function receive(string $queueName, array $options = []): array
    {
        return $this->queue($queueName)->receive($options);
    }

    /** @param array{maxMessages?:int,visibilityTimeout?:int,waitTimeSeconds?:int} $options */
    public function subscribe(string $queueName, callable $handler, array $options = []): callable
    {
        return $this->queue($queueName)->subscribe($handler, $options);
    }
}
