<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\RateLimit;
use Molecule\Core\WindowLimiter;

/** @phpstan-import-type Result from RateLimit */
final class MemoryRateLimit extends WindowLimiter
{
    /** @var array<string,array{int,int,int,int}> */
    private array $buckets = [];

    /** @param (\Closure():int)|null $clock */
    public function __construct(?\Closure $clock = null, private readonly bool $legacyWindows = false)
    {
        parent::__construct($clock);
    }

    /** @return array{int,int,int,int} */
    private function bucket(string $key, int $window, int $max, int $now): array
    {
        if (isset($this->buckets[$key])) {
            if ($now - $this->buckets[$key][0] < ($this->legacyWindows ? $window : $this->buckets[$key][2])) {
                return $this->buckets[$key];
            }
            unset($this->buckets[$key]);
        }
        if (count($this->buckets) >= 10000) {
            $earliest = null;
            foreach ($this->buckets as $id => [$start,,$duration]) {
                if ($this->legacyWindows) {
                    $duration = $window;
                }
                if ($now - $start >= $duration) {
                    unset($this->buckets[$id]);

                    return [$now, 0, $window, $max];
                }
                if ($earliest === null || $start + $duration < $earliest[0] + $earliest[2]) {
                    $earliest = [$start, $max, $duration, $max];
                }
                if ($this->legacyWindows) {
                    break;
                }
            }

            return $earliest;
        }

        return [$now, 0, $window, $max];
    }

    /** @return Result */
    public function check(string $key): array
    {
        $now = $this->now();
        [$start,$used,$window,$max] = $this->bucket($this->key($key), $this->window, $this->max, $now);

        if ($this->legacyWindows) {
            $max = $this->max;
            $window = $this->window;
        }

        return $this->result($used, $used < $max, $max, $start + $window, $now);
    }

    /** @param array<string,mixed> $options
     * @return Result */
    public function consume(string $key, int|float $cost = 1, array $options = []): array
    {
        $cost = $this->cost($cost);
        [$window,$max] = $this->limits($options);
        $key = $this->key($key);
        $now = $this->now();
        [$start,$used,$activeWindow,$activeMax] = $this->bucket($key, $window, $max, $now);
        if (! $this->legacyWindows) {
            if (! isset($options['windowMs'])) {
                $window = $activeWindow;
            }
            if (! isset($options['max'])) {
                $max = $activeMax;
            }
        }
        $allowed = $used + $cost <= $max;
        if ($allowed) {
            $used += $cost;
            $this->buckets[$key] = [$start, $used, $window, $max];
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
        if (! isset($this->buckets[$key]) || $this->now() - $this->buckets[$key][0] >= ($this->legacyWindows ? $this->window : $this->buckets[$key][2])) {
            return;
        }
        $this->buckets[$key][1] -= $cost;
        if ($this->buckets[$key][1] <= 0) {
            unset($this->buckets[$key]);
        }
    }
}
