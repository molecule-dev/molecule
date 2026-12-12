<?php

declare(strict_types=1);

namespace Molecule\Core;

use Closure;
use RangeException;

/** @phpstan-import-type Result from RateLimit */
abstract class WindowLimiter
{
    protected int $window = 60000;

    protected int $max = 100;

    private string $prefix = '';

    /** @param (Closure():int)|null $clock */
    public function __construct(private readonly ?Closure $clock = null) {}

    protected function now(): int
    {
        return $this->clock ? ($this->clock)() : (int) floor(microtime(true) * 1000);
    }

    protected function key(string $key): string
    {
        return $this->prefix === '' ? $key : $this->prefix.':'.$key;
    }

    private function safe(mixed $n): bool
    {
        return (is_int($n) || is_float($n)) && abs($n) <= 9007199254740991 && (int) $n == $n;
    }

    protected function cost(int|float $cost, bool $refund = false): int
    {
        if (! $this->safe($cost) || $cost <= 0) {
            throw new RangeException($refund ? 'Refund cost must be a safe integer' : 'Rate limit cost must be a positive safe integer');
        }

        return (int) $cost;
    }

    /** @param array<string,mixed> $options
     * @return array{int,int} */
    protected function limits(array $options): array
    {
        $window = $options['windowMs'] ?? $this->window;
        $max = $options['max'] ?? $this->max;
        if (! $this->safe($window) || $window <= 0 || ! $this->safe($max) || $max < 0) {
            throw new RangeException('Rate limit windowMs must be a positive safe integer and max a nonnegative safe integer');
        }

        return [(int) $window, (int) $max];
    }

    /** @param array<string,mixed> $options */
    public function configure(array $options): void
    {
        [$this->window,$this->max] = $this->limits($options);
        $this->prefix = $options['keyPrefix'] ?? $this->prefix;
    }

    /** @return Result */
    protected function result(int $used, bool $allowed, int $total, int $resetAt, int $now): array
    {
        $remaining = max(0, $total - $used);
        $result = compact('allowed', 'remaining', 'total', 'resetAt');
        if (! $allowed) {
            $result['retryAfter'] = max(1, (int) ceil(($resetAt - $now) / 1000));
        }

        return $result;
    }

    /** @return Result */
    abstract public function check(string $key): array;

    public function getRemaining(string $key): int
    {
        return $this->check($key)['remaining'];
    }
}
