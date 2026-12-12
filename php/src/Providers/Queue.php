<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use Illuminate\Support\Str;
use Molecule\Core\QueueHandle;
use Redis;
use Revolt\EventLoop;
use Throwable;

final class Queue implements QueueHandle
{
    /** @var array<string,array{payload:string,visible:float,count:int,handle:string}> */
    private array $messages = [];

    private readonly string $index;

    private readonly string $data;

    private bool $closed = false;

    /** @var array<string,array{expires:float,id:string}> */
    private array $dedup = [];

    /** @param array{fifo?:bool,messageRetentionSeconds?:int,visibilityTimeout?:int,deadLetterQueue?:array{name:string,maxReceiveCount?:int},visibilityTimeoutSeconds?:int,maxReceiveCount?:int,redeliveryDelaySeconds?:int,handlerFailureRedeliveryDelaySeconds?:int} $config
     * @param (\Closure(string):Queue)|null $resolve */
    public function __construct(public readonly string $name, private readonly ?Redis $redis = null, private readonly array $config = [], private readonly ?\Closure $resolve = null)
    {
        $this->index = 'mlcl:queue:{'.hash('sha256', $name).'}';
        $this->data = $this->index.':payloads';
    }

    /** @param array{body:mixed,id?:string,delaySeconds?:int,attributes?:array<string,mixed>,deduplicationId?:string,groupId?:string} $message */
    public function send(array $message): string
    {
        $this->assertOpen();
        $dedup = ($this->config['fifo'] ?? false) ? ($message['deduplicationId'] ?? '') : '';
        if ($dedup !== '') {
            $now = microtime(true);
            $this->dedup = array_filter($this->dedup, static fn (array $entry): bool => $entry['expires'] > $now);
            if (isset($this->dedup[$dedup])) {
                return $this->dedup[$dedup]['id'];
            }
        }
        $id = $message['id'] ?? ($this->redis ? ($message['deduplicationId'] ?? null) : null) ?? (string) Str::uuid();
        $now = microtime(true);
        if ($dedup !== '') {
            $this->dedup[$dedup] = ['id' => $id, 'expires' => $now + 300];
        }
        $visible = $now + ($message['delaySeconds'] ?? 0);
        $payload = json_encode(['id' => $id, 'body' => $message['body'], 'attributes' => $message['attributes'] ?? null, 'time' => $now, 'groupId' => $message['groupId'] ?? ''], JSON_THROW_ON_ERROR);
        if ($this->redis !== null) {
            $this->redis->eval(<<<'LUA'
if redis.call("HSETNX",KEYS[2],ARGV[1],ARGV[2]) == 1 then
    redis.call("ZADD",KEYS[1],ARGV[3],ARGV[1])
end
return 1
LUA, [$this->index, $this->data, $id, $payload, sprintf('%.6f', $visible)], 2);
        } else {
            $this->messages[(string) Str::uuid()] = ['payload' => $payload, 'visible' => $visible, 'count' => 0, 'handle' => ''];
        }

        return $id;
    }

    /** @param list<array{body:mixed,id?:string,delaySeconds?:int,attributes?:array<string,mixed>,deduplicationId?:string,groupId?:string}> $messages
     * @return list<string>
     */
    public function sendBatch(array $messages): array
    {
        return array_map($this->send(...), $messages);
    }

    /** @param array{maxMessages?:int,visibilityTimeout?:int,waitTimeSeconds?:int} $options
     * @return list<ReceivedMessage>
     */
    public function receive(array $options = []): array
    {
        if ($this->closed) {
            return [];
        }
        $limit = $options['maxMessages'] ?? 10;
        if ($limit <= 0) {
            return [];
        }
        $deadline = microtime(true) + ($options['waitTimeSeconds'] ?? 0);
        do {
            $result = $this->poll($limit, $options['visibilityTimeout'] ?? $this->config['visibilityTimeout'] ?? $this->config['visibilityTimeoutSeconds'] ?? 30);
            if ($result || microtime(true) >= $deadline) {
                return $result;
            }
            usleep(10000);
        } while (true);
    }

    /** @return list<ReceivedMessage> */
    private function poll(int $limit, int $timeout): array
    {
        $result = [];
        $now = microtime(true);
        // The TS Redis pull API peeks. It only removes a waiting job on explicit ack.
        if ($this->redis !== null) {
            $ids = $this->redis->zRangeByScore($this->index, '-inf', sprintf('%.6f', $now), ['limit' => [0, $limit]]);
            foreach ($ids as $id) {
                $payload = $this->redis->hGet($this->data, $id);
                if (is_string($payload)) {
                    $result[] = $this->message($id, $id, $payload, 1);
                }
            }

            return $result;
        }
        $blocked = [];
        $fifo = $this->config['fifo'] ?? false;
        if ($fifo) {
            foreach ($this->messages as $entry) {
                if ($entry['handle'] !== '' && $entry['visible'] > $now) {
                    $blocked[json_decode($entry['payload'], true, flags: JSON_THROW_ON_ERROR)['groupId']] = true;
                }
            }
        }
        foreach ($this->messages as $key => $entry) {
            if ($entry['handle'] !== '' && $entry['visible'] > $now) {
                continue;
            }
            $data = json_decode($entry['payload'], true, flags: JSON_THROW_ON_ERROR);
            if (isset($this->config['messageRetentionSeconds']) && $now >= $data['time'] + $this->config['messageRetentionSeconds']) {
                unset($this->messages[$key]);

                continue;
            }
            if ($fifo) {
                if (isset($blocked[$data['groupId']])) {
                    continue;
                }
                $blocked[$data['groupId']] = true;
            }
            if ($entry['visible'] > $now) {
                continue;
            }
            $dead = $this->config['deadLetterQueue'] ?? null;
            if ($entry['count'] >= ($dead['maxReceiveCount'] ?? $this->config['maxReceiveCount'] ?? 3)) {
                unset($this->messages[$key]);
                if ($dead && $dead['name'] !== $this->name && $this->resolve) {
                    ($this->resolve)($dead['name'])->send($data);
                } else {
                    error_log("Memory queue $this->name dropped a message after exceeding its delivery cap.");
                }

                continue;
            }
            $handle = (string) Str::uuid();
            $this->messages[$key]['handle'] = $handle;
            $this->messages[$key]['visible'] = $now + $timeout;
            $result[] = $this->message($key, $handle, $entry['payload'], ++$this->messages[$key]['count']);
            if (count($result) >= $limit) {
                break;
            }
        }

        return $result;
    }

    private function message(string $key, string $handle, string $payload, int $count): ReceivedMessage
    {
        $data = json_decode($payload, true, flags: JSON_THROW_ON_ERROR);

        return new ReceivedMessage($data['id'], $data['body'], $handle, $data['attributes'], $count, DateTimeImmutable::createFromTimestamp($data['time']), function (bool $ack, bool $requeue = true) use ($key, $handle, $payload): void {
            $ack = $ack || ! $requeue;
            if ($this->redis !== null) {
                if ($ack) {
                    $this->redis->eval(<<<'LUA'
if redis.call("HGET",KEYS[2],ARGV[1]) == ARGV[2] then
    redis.call("HDEL",KEYS[2],ARGV[1])
    redis.call("ZREM",KEYS[1],ARGV[1])
end
return 1
LUA, [$this->index, $this->data, $key, $payload], 2);
                }

                return;
            }
            if (($this->messages[$key]['handle'] ?? null) !== $handle) {
                return;
            }
            if ($ack) {
                unset($this->messages[$key]);
            } else {
                $this->messages[$key]['handle'] = '';
                $this->messages[$key]['visible'] = microtime(true) + ($this->config['redeliveryDelaySeconds'] ?? 0);
            }
        });
    }

    /** @var array<string,true> */
    private array $subscriptions = [];

    /** @param array{maxMessages?:int,visibilityTimeout?:int,waitTimeSeconds?:int} $options */
    public function subscribe(callable $handler, array $options = []): callable
    {
        $this->assertOpen();
        $watcher = EventLoop::repeat(0.01, function (string $watcher) use ($handler, $options): void {
            $count = $options['maxMessages'] ?? 1;
            for ($i = 0; $i < $count && isset($this->subscriptions[$watcher]); $i++) {
                $item = $this->receive(['maxMessages' => 1, 'visibilityTimeout' => $options['visibilityTimeout'] ?? $this->config['visibilityTimeout'] ?? $this->config['visibilityTimeoutSeconds'] ?? 30])[0] ?? null;
                if (! $item) {
                    return;
                }
                try {
                    $handler($item);
                    $item->ack();
                } catch (Throwable) {
                    // Hold a failed memory lease for one second before retry.
                    foreach ($this->messages as $key => $entry) {
                        if ($entry['handle'] === $item->receiptHandle) {
                            $this->messages[$key]['handle'] = '';
                            $this->messages[$key]['visible'] = microtime(true) + ($this->config['handlerFailureRedeliveryDelaySeconds'] ?? 1);
                            break;
                        }
                    }

                    return;
                }
            }
        });
        $this->subscriptions[$watcher] = true;

        return function () use ($watcher): void {
            unset($this->subscriptions[$watcher]);
            EventLoop::cancel($watcher);
        };
    }

    public function stop(): void
    {
        foreach (array_keys($this->subscriptions) as $watcher) {
            EventLoop::cancel($watcher);
        }
        $this->subscriptions = [];
        $this->dedup = $this->messages = [];
        $this->closed = true;
    }

    private function assertOpen(): void
    {
        if ($this->closed) {
            throw new \LogicException('Memory queue "'.$this->name.'" is closed');
        }
    }

    public function size(): int
    {
        return $this->redis ? (int) $this->redis->zCard($this->index) : count($this->messages);
    }

    public function purge(): void
    {
        $this->redis?->del($this->index, $this->data);
        $this->messages = [];
    }
}
