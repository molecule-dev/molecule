<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use Illuminate\Support\Str;
use Redis;

final class Queue
{
    /** @var array<string,array{payload:string,visible:float,count:int,handle:string}> */
    private array $messages = [];

    private readonly string $index;

    private readonly string $data;

    public function __construct(public readonly string $name, private readonly ?Redis $redis = null)
    {
        $this->index = 'mlcl:queue:{'.hash('sha256', $name).'}';
        $this->data = $this->index.':payloads';
    }

    /** @param array{body:mixed,id?:string,delaySeconds?:int,attributes?:array<string,mixed>,deduplicationId?:string} $message */
    public function send(array $message): string
    {
        $id = $message['id'] ?? ($this->redis ? ($message['deduplicationId'] ?? null) : null) ?? (string) Str::uuid();
        $now = microtime(true);
        $visible = $now + ($message['delaySeconds'] ?? 0);
        $payload = json_encode(['id' => $id, 'body' => $message['body'], 'attributes' => $message['attributes'] ?? null, 'time' => $now], JSON_THROW_ON_ERROR);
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

    /** @param list<array{body:mixed,id?:string,delaySeconds?:int,attributes?:array<string,mixed>,deduplicationId?:string}> $messages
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
        $limit = $options['maxMessages'] ?? 10;
        if ($limit <= 0) {
            return [];
        }
        $deadline = microtime(true) + ($options['waitTimeSeconds'] ?? 0);
        do {
            $result = $this->poll($limit, $options['visibilityTimeout'] ?? 30);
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
        foreach ($this->messages as $key => $entry) {
            if ($entry['visible'] > $now) {
                continue;
            }
            if ($entry['count'] >= 3) {
                unset($this->messages[$key]);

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

        return new ReceivedMessage($data['id'], $data['body'], $handle, $data['attributes'], $count, DateTimeImmutable::createFromTimestamp($data['time']), function (bool $ack) use ($key, $handle, $payload): void {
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
                $this->messages[$key]['visible'] = microtime(true);
            }
        });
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
