<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;

final class DefaultBalancer
{
    public readonly string $name;

    /** @var array<string,int> */
    private array $cursor = [];

    /** @var array<string,int> */
    private array $failures = [];

    /** @var array<string,bool> */
    private array $draining = [];

    public function __construct(private readonly int $failureCooldownMs = 10000, private readonly ?Closure $now = null)
    {
        $this->name = 'default';
    }

    private function now(): int
    {
        return $this->now ? ($this->now)() : (int) floor(microtime(true) * 1000);
    }

    /** @param array<string,mixed> $member */
    public static function upstreamKey(array $member): string
    {
        return $member['host'].':'.$member['port'];
    }

    /** @param array<string,mixed> $member */
    public function noteFailure(array $member): void
    {
        $this->failures[self::upstreamKey($member)] = $this->now();
    }

    /** @param array<string,mixed> $member */
    public function noteSuccess(array $member): void
    {
        unset($this->failures[self::upstreamKey($member)]);
    }

    /** @param array<string,mixed> $member */
    public function isSuspect(array $member): bool
    {
        $at = $this->failures[self::upstreamKey($member)] ?? null;

        return $at !== null && $this->now() - $at < max(0, $this->failureCooldownMs);
    }

    public function markDraining(string $key): void
    {
        $this->draining[$key] = true;
    }

    public function clearDraining(string $key): void
    {
        unset($this->draining[$key]);
    }

    /** @param array<string,mixed> $member */
    public function isDraining(array $member): bool
    {
        return ($member['draining'] ?? false) === true || isset($this->draining[self::upstreamKey($member)]);
    }

    public function reset(): void
    {
        $this->cursor = $this->failures = $this->draining = [];
    }

    /** @param list<array<string,mixed>> $members
     * @return array<string,mixed> */
    public function pick(string $host, array $members): array
    {
        return $this->choose($host, $members, null);
    }

    /** @param array<string,mixed> $avoid
     * @param list<array<string,mixed>> $members
     * @return array<string,mixed> */
    public function pickRetry(string $host, array $avoid, array $members): array
    {
        return $this->choose($host, $members, self::upstreamKey($avoid));
    }

    /** @param list<array<string,mixed>> $members
     * @return array<string,mixed> */
    private function choose(string $host, array $members, ?string $avoid): array
    {
        $count = count($members);
        if (! $count) {
            throw new RuntimeException(($avoid === null ? 'pickUpstream' : 'pickRetryUpstream').': the upstream set is empty');
        }
        if ($count === 1) {
            return $members[0];
        }
        $start = $this->cursor[$host] ?? 0;
        if ($avoid !== null && $start >= $count) {
            $start = 0;
        }
        $chosen = null;
        for ($i = 0; $i < $count; $i++) {
            $index = ($start + $i) % $count;
            $member = $members[$index];
            if ($avoid === self::upstreamKey($member)) {
                continue;
            }
            $chosen ??= $index;
            if (! $this->isSuspect($member) && ! $this->isDraining($member)) {
                $chosen = $index;
                break;
            }
        }
        if ($chosen === null) {
            return $members[0];
        }
        $this->cursor[$host] = ($chosen + 1) % $count;

        return $members[$chosen];
    }
}
