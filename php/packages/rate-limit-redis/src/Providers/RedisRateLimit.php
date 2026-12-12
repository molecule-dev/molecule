<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Molecule\Core\RateLimit;
use Molecule\Core\WindowLimiter;
use RangeException;
use Redis;
use RuntimeException;
use Throwable;

/** @phpstan-import-type Result from RateLimit */
final class RedisRateLimit extends WindowLimiter
{
    private ?Redis $client = null;

    /** @param Closure():Redis $connect
     * @param (Closure():int)|null $clock */
    public function __construct(private readonly Closure $connect, private readonly string $redisPrefix = 'rl:', private readonly string $failMode = 'closed', ?Closure $clock = null)
    {
        parent::__construct($clock);
    }

    private function redis(): Redis
    {
        return $this->client ??= ($this->connect)();
    }

    private function fullKey(string $key): string
    {
        return $this->redisPrefix.$this->key($key);
    }

    /** @return Result */
    public function check(string $key): array
    {
        return $this->reserve($key, 0, $this->window, $this->max);
    }

    /** @param array<string,mixed> $options
     * @return Result */
    public function consume(string $key, int|float $cost = 1, array $options = []): array
    {
        [$window,$max] = $this->limits($options);
        $cost = $this->cost($cost);
        if ($cost > 1000 && $cost <= $max) {
            throw new RangeException('A Redis rate limit operation can consume at most 1000 tokens');
        }

        return $this->reserve($key, $cost, $window, $max);
    }

    /** @return Result */
    private function reserve(string $key, int $cost, int $window, int $max): array
    {
        $now = $this->now();
        try {
            $result = $this->redis()->eval(<<<'LUA'
redis.call('ZREMRANGEBYSCORE',KEYS[1],0,ARGV[1])
local used=redis.call('ZCARD',KEYS[1])
local cost=tonumber(ARGV[2])
local max=tonumber(ARGV[3])
if used+math.max(cost,1)>max then return {0,used} end
if cost>0 then
    for i=1,cost do
        redis.call('ZADD',KEYS[1],ARGV[4],ARGV[5]..':'..i)
    end
    redis.call('PEXPIRE',KEYS[1],ARGV[6])
end
return {1,used+cost}
LUA, [$this->fullKey($key), $now - $window, $cost, $max, $now, bin2hex(random_bytes(16)), $window], 1);
            if (! is_array($result) || count($result) !== 2 || ! in_array($result[0], [0, 1], true) || ! is_int($result[1]) || $result[1] < 0) {
                throw new RuntimeException('Invalid Redis rate limit response');
            }
            [$ok,$used] = $result;
        } catch (Throwable) {
            error_log('Redis rate limit operation failed.');
            $used = $this->failMode === 'open' ? 0 : $max;
            $ok = $used + max(1, $cost) <= $max ? 1 : 0;
        }

        return $this->result($used, $ok === 1, $max, $now + $window, $now);
    }

    public function reset(string $key): void
    {
        $this->redis()->del($this->fullKey($key));
    }

    public function refund(string $key, int|float $cost = 1): void
    {
        if ($cost <= 0) {
            return;
        }
        $cost = $this->cost($cost, true);
        try {
            $this->redis()->zRemRangeByRank($this->fullKey($key), -$cost, -1);
        } catch (Throwable) {
            error_log('Redis rate limit refund failed.');
        }
    }
}
