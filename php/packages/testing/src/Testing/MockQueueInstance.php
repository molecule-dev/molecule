<?php

declare(strict_types=1);

namespace Molecule\Testing;

use Ramsey\Uuid\Uuid;

/**
 * In-memory mock queue instance matching `@molecule/api-testing`'s mock queue.
 */
final class MockQueueInstance
{
    /** @var list<array{id:string,body:mixed}> */
    public array $messages = [];

    /** @var array<string,callable> */
    private array $subscribers = [];

    public function __construct(public readonly string $name) {}

    /** @param array{id?:string,body:mixed} $message */
    public function send(array $message): string
    {
        $id = $message['id'] ?? Uuid::uuid4()->toString();
        $this->messages[] = ['id' => $id, 'body' => $message['body']];

        foreach ($this->subscribers as $handler) {
            $received = $this->wrapMessage($id, $message['body']);
            $handler($received);
        }

        return $id;
    }

    /**
     * @param  list<array{id?:string,body:mixed}>  $messages
     * @return list<string>
     */
    public function sendBatch(array $messages): array
    {
        $ids = [];
        foreach ($messages as $msg) {
            $ids[] = $this->send($msg);
        }

        return $ids;
    }

    /**
     * @param  array{maxMessages?:int}|null  $options
     * @return list<array{id:string,body:mixed,receiptHandle:string,ack:callable():void,nack:callable():void}>
     */
    public function receive(?array $options = null): array
    {
        $max = $options['maxMessages'] ?? 10;
        $slice = array_slice($this->messages, 0, $max);

        return array_map(fn (array $m): array => $this->wrapMessage($m['id'], $m['body']), $slice);
    }

    /** @return callable():void */
    public function subscribe(callable $handler): callable
    {
        $id = Uuid::uuid4()->toString();
        $this->subscribers[$id] = $handler;

        return function () use ($id): void {
            unset($this->subscribers[$id]);
        };
    }

    public function size(): int
    {
        return count($this->messages);
    }

    public function purge(): void
    {
        $this->messages = [];
    }

    /**
     * @return array{id:string,body:mixed,receiptHandle:string,ack:callable():void,nack:callable():void}
     */
    private function wrapMessage(string $id, mixed $body): array
    {
        return [
            'id' => $id,
            'body' => $body,
            'receiptHandle' => $id,
            'ack' => function () use ($id): void {
                foreach ($this->messages as $idx => $m) {
                    if ($m['id'] === $id) {
                        array_splice($this->messages, $idx, 1);
                        break;
                    }
                }
            },
            'nack' => static function (): void {},
        ];
    }
}
