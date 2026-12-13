<?php

declare(strict_types=1);

namespace Molecule\Core;

interface QueueHandle
{
    /** @param array{body:mixed,id?:string,delaySeconds?:int,attributes?:array<string,mixed>,deduplicationId?:string,groupId?:string} $message */
    public function send(array $message): string;

    /** @param array{maxMessages?:int,visibilityTimeout?:int,waitTimeSeconds?:int} $options
     * @return list<object> */
    public function receive(array $options = []): array;

    /** @param array{maxMessages?:int,visibilityTimeout?:int,waitTimeSeconds?:int} $options */
    public function subscribe(callable $handler, array $options = []): callable;
}
