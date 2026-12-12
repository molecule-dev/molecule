<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use Molecule\Core\QueueHandle;
use Ramsey\Uuid\Uuid;
use Redis;
use Revolt\EventLoop;

/** BullMQ waiting lists store newest first. Pull reads peek, workers claim from the tail. */
final class RedisQueue implements QueueHandle
{
    private readonly string $key;

    /** @var array<string,true> */
    private array $workers = [];

    private bool $closed = false;

    public function __construct(private readonly Redis $redis, public readonly string $name, string $prefix)
    {
        $this->key = $prefix.':'.$name.':';
    }

    /** @param list<string|int> $args */
    private function script(string $body, array $args = []): mixed
    {
        if ($this->closed) {
            throw new \LogicException('Queue is closed.');
        }
        $result = $this->redis->eval($body, [$this->key, ...$args], 1);
        if ($result === false) {
            throw new \RuntimeException('Redis queue operation failed.');
        }

        return $result;
    }

    public function send(array $message): string
    {
        $id = $message['id'] ?? $message['deduplicationId'] ?? Uuid::uuid4()->toString();
        if ($id === '' || str_contains($id, ':') || ctype_digit($id) || in_array($id, ['wait', 'paused', 'active', 'meta', 'id', 'events', 'delayed', 'completed', 'failed', 'waiting-children', 'prioritized', 'marker', 'stalled', 'repeat', 'limiter', 'pc', 'stalled-check'], true)) {
            throw new \InvalidArgumentException('Invalid job ID.');
        }
        $delay = max(0, ($message['delaySeconds'] ?? 0) * 1000);
        $data = ['__molecule_queue_envelope' => 1, 'body' => $message['body']];
        if (isset($message['attributes'])) {
            $data['attributes'] = (object) $message['attributes'];
        }
        $opts = ['jobId' => $id, 'attempts' => 3, 'backoff' => ['type' => 'exponential', 'delay' => 1000]];
        if ($delay) {
            $opts['delay'] = $delay;
        }
        $this->script(<<<'LUA'
local p=KEYS[1]
local id=ARGV[1]
local job=p..id
local seq=redis.call('INCR',p..'id')
if redis.call('EXISTS',job)==1 then return 0 end
local now=tonumber(ARGV[4])
local delay=tonumber(ARGV[5])
redis.call('HSET',job,'name','message','data',ARGV[2],'opts',ARGV[3],'timestamp',now,'delay',delay,'priority',0)
redis.call('HSETNX',p..'meta','opts.maxLenEvents',10000)
local state='waiting'
if delay>0 then
    state='delayed'
    redis.call('ZADD',p..'delayed',(now+delay)*4096+seq%4096,id)
    redis.call('ZADD',p..'marker','LT',now+delay,'1')
elseif redis.call('HEXISTS',p..'meta','paused')==1 then
    redis.call('LPUSH',p..'paused',id)
else
    redis.call('LPUSH',p..'wait',id)
    redis.call('ZADD',p..'marker',0,'0')
end
redis.call('XADD',p..'events','MAXLEN','~',10000,'*','event',state,'jobId',id)
return 1
LUA, [$id, json_encode($data, JSON_THROW_ON_ERROR), json_encode($opts, JSON_THROW_ON_ERROR), (int) floor(microtime(true) * 1000), $delay]);

        return $id;
    }

    /** @param list<array{body:mixed,id?:string,delaySeconds?:int,attributes?:array<string,mixed>,deduplicationId?:string,groupId?:string}> $messages
     * @return list<string> */
    public function sendBatch(array $messages): array
    {
        return array_map($this->send(...), $messages);
    }

    private function message(string $id, ?string $token = null): ?ReceivedMessage
    {
        $job = $this->redis->hGetAll($this->key.$id);
        if (! is_array($job) || ! isset($job['data'])) {
            return null;
        }
        $raw = json_decode($job['data'], true, flags: JSON_THROW_ON_ERROR);
        $envelope = ($raw['__molecule_queue_envelope'] ?? null) === 1;
        $at = isset($job['timestamp']) ? DateTimeImmutable::createFromTimestamp(((int) $job['timestamp']) / 1000) : null;
        $body = $envelope ? $raw['body'] : $raw;
        $attributes = $envelope ? ($raw['attributes'] ?? null) : null;

        return new ReceivedMessage($id, $body, $id, $attributes, 1 + (int) ($job['atm'] ?? 0), $at, function (bool $ack) use ($id, $job, $token) {
            if ($token !== null || ! $ack) {
                return;
            }
            $this->script(<<<'LUA'
local p=KEYS[1]
local job=p..ARGV[1]
if redis.call('HGET',job,'timestamp')~=ARGV[2] or redis.call('EXISTS',job..':lock')==1 then return 0 end
if redis.call('LREM',p..'wait',1,ARGV[1])==1 or redis.call('LREM',p..'paused',1,ARGV[1])==1 then
    return redis.call('DEL',job,job..':logs')
end
return 0
LUA, [$id, $job['timestamp'] ?? '']);
        });
    }

    /** @return list<ReceivedMessage> */
    public function receive(array $options = []): array
    {
        $limit = $options['maxMessages'] ?? 10;
        if ($limit <= 0 || $this->closed) {
            return [];
        }
        $out = [];
        foreach (['wait', 'paused'] as $state) {
            foreach ($this->redis->lRange($this->key.$state, 0, $limit - 1) ?: [] as $id) {
                $message = $this->message($id);
                if ($message !== null) {
                    $out[] = $message;
                }
                if (count($out) >= $limit) {
                    break 2;
                }
            }
        }

        return $out;
    }

    public function size(): int
    {
        return (int) $this->script(<<<'LUA'
local p=KEYS[1]
return redis.call('LLEN',p..'wait')+redis.call('LLEN',p..'paused')+redis.call('LLEN',p..'active')+redis.call('ZCARD',p..'delayed')
LUA);
    }

    private function work(callable $handler): void
    {
        $token = bin2hex(random_bytes(16));
        $id = $this->script(<<<'LUA'
local p=KEYS[1]
if redis.call('HEXISTS',p..'meta','paused')==1 then return '' end
local now=tonumber(ARGV[1])
for _,j in ipairs(redis.call('ZRANGEBYSCORE',p..'delayed',0,(now+1)*4096-1,'LIMIT',0,100)) do
    redis.call('ZREM',p..'delayed',j)
    redis.call('HSET',p..j,'delay',0)
    redis.call('LPUSH',p..'wait',j)
end
for _,j in ipairs(redis.call('LRANGE',p..'active',0,99)) do
    if redis.call('EXISTS',p..j..':lock')==0 then
        redis.call('LREM',p..'active',1,j)
        redis.call('RPUSH',p..'wait',j)
    end
end
local id=redis.call('RPOPLPUSH',p..'wait',p..'active')
if not id then return '' end
redis.call('SET',p..id..':lock',ARGV[2],'PX',30000)
redis.call('HSET',p..id,'processedOn',now)
redis.call('HINCRBY',p..id,'ats',1)
return id
LUA, [(int) floor(microtime(true) * 1000), $token]);
        if (! is_string($id) || $id === '') {
            return;
        }
        $failure = '';
        try {
            $item = $this->message($id, $token);
            if (! $item) {
                throw new \RuntimeException('Missing job.');
            }
            $handler(new ReceivedMessage($id, $item->body, $id, $item->attributes, $item->receiveCount, $item->sentTimestamp, static function (bool $ack) use (&$failure) {
                if (! $ack) {
                    $failure = 'The Redis queue subscriber rejected the message.';
                }
            }));
        } catch (\Throwable) {
            $failure = 'The Redis queue subscriber failed.';
        }
        $this->script(<<<'LUA'
local p=KEYS[1]
local id=ARGV[1]
local job=p..id
if redis.call('GET',job..':lock')~=ARGV[2] then return 0 end
redis.call('DEL',job..':lock')
redis.call('LREM',p..'active',1,id)
local attempt=redis.call('HINCRBY',job,'atm',1)
local now=tonumber(ARGV[3])
local state='completed'
if ARGV[4]~='' then
    redis.call('HSET',job,'failedReason',ARGV[4])
    if attempt<3 then
        local delay=1000*2^(attempt-1)
        redis.call('HSET',job,'delay',delay)
        redis.call('ZADD',p..'delayed',(now+delay)*4096,id)
        redis.call('ZADD',p..'marker','LT',now+delay,'1')
        return 1
    end
    state='failed'
else
    redis.call('HDEL',job,'failedReason')
    redis.call('HSET',job,'returnvalue','null')
end
redis.call('HSET',job,'finishedOn',now)
redis.call('ZADD',p..state,now,id)
redis.call('XADD',p..'events','MAXLEN','~',10000,'*','event',state,'jobId',id)
return 1
LUA, [$id, $token, (int) floor(microtime(true) * 1000), $failure]);
    }

    public function subscribe(callable $handler, array $options = []): callable
    {
        $watcher = EventLoop::repeat(0.05, function () use ($handler) {
            $this->work($handler);
        });
        $this->workers[$watcher] = true;

        return function () use ($watcher) {
            EventLoop::cancel($watcher);
            unset($this->workers[$watcher]);
        };
    }

    public function purge(): void
    {
        $this->clear(false);
    }

    private function clear(bool $destroy): void
    {
        $this->script(<<<'LUA'
local p=KEYS[1]
local function remove(id)
    redis.call('DEL',p..id,p..id..':logs',p..id..':lock')
end
local lists={'wait','paused'}
if ARGV[1]=='yes' then table.insert(lists,'active') end
for _,state in ipairs(lists) do
    for _,id in ipairs(redis.call('LRANGE',p..state,0,-1)) do remove(id) end
    redis.call('DEL',p..state)
end
if ARGV[1]=='yes' then
    for _,state in ipairs({'delayed','completed','failed','prioritized','waiting-children'}) do
        for _,id in ipairs(redis.call('ZRANGE',p..state,0,-1)) do remove(id) end
        redis.call('DEL',p..state)
    end
    redis.call('DEL',p..'meta',p..'events',p..'marker',p..'id',p..'stalled',p..'stalled-check',p..'pc',p..'limiter')
end
return 1
LUA, [$destroy ? 'yes' : 'no']);
    }

    public function destroy(): void
    {
        $this->clear(true);
        $this->stop();
    }

    public function stop(): void
    {
        foreach (array_keys($this->workers) as $watcher) {
            EventLoop::cancel($watcher);
        }
        $this->workers = [];
        $this->closed = true;
    }
}
