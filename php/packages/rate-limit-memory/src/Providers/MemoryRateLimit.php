<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\RateLimit;
use Molecule\Core\WindowLimiter;

/** @phpstan-import-type Result from RateLimit */
final class MemoryRateLimit extends WindowLimiter
{
    /** @var array<string,array{int,int}> */
    private array $buckets = [];

    /** @return array{int,int} */
    private function bucket(string $key, int $window, int $max, int $now): array
    {
        if (isset($this->buckets[$key])) {
            if ($now - $this->buckets[$key][0] < $window) {
                return $this->buckets[$key];
            }
            unset($this->buckets[$key]);
        }
        if (count($this->buckets) >= 10000) {
            $oldest = array_key_first($this->buckets);
            $start = $this->buckets[$oldest][0];
            if ($now - $start < $window) {
                return [$start, $max];
            }
            unset($this->buckets[$oldest]);
        }

        return [$now, 0];
    }

    /** @return Result */
    public function check(string $key): array
    {
        $now = $this->now();
        [$start,$used] = $this->bucket($this->key($key), $this->window, $this->max, $now);

        return $this->result($used, $used < $this->max, $this->max, $start + $this->window, $now);
    }

    /** @param array<string,mixed> $options
     * @return Result */
    public function consume(string $key, int|float $cost = 1, array $options = []): array
    {
        $cost = $this->cost($cost);
        [$window,$max] = $this->limits($options);
        $key = $this->key($key);
        $now = $this->now();
        [$start,$used] = $this->bucket($key, $window, $max, $now);
        $allowed = $used + $cost <= $max;
        if ($allowed) {
            $used += $cost;
            $this->buckets[$key] = [$start, $used];
        }

        return $this->result($used, $allowed, $max, $start + $window, $now);
    }

    public function reset(string $key): void
    {
        unset($this->buckets[$this->key($key)]);
    }

    public function refund(string $key, int|float $cost = 1): void
    {
        if ($cost <= 0) {
            return;
        }
        $cost = $this->cost($cost, true);
        $key = $this->key($key);
        if (! isset($this->buckets[$key]) || $this->now() - $this->buckets[$key][0] >= $this->window) {
            return;
        }
        $this->buckets[$key][1] -= $cost;
        if ($this->buckets[$key][1] <= 0) {
            unset($this->buckets[$key]);
        }
    }
}
