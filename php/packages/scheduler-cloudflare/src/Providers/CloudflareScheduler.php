<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\Tasks;

final class CloudflareScheduler extends Tasks
{
    private bool $sweeping = false;

    public function __construct(private readonly bool $respectIntervalWithinIsolate = false)
    {
        parent::__construct(0);
    }

    protected function driven(): bool
    {
        return true;
    }

    /** @return list<array<string,mixed>> */
    public function runDueTasks(): array
    {
        if (! $this->started) {
            return [];
        }
        if ($this->sweeping) {
            return $this->getAllStatuses();
        }
        $this->sweeping = true;
        $now = microtime(true);
        try {
            $snapshot = $this->tasks;
            foreach ($snapshot as $name => $entry) {
                if (! $this->started) {
                    break;
                }
                if (! $entry->status['enabled'] || ! $this->current($name, $entry)) {
                    continue;
                }
                $last = $entry->status['lastRunAt'];
                if ($this->respectIntervalWithinIsolate && $last !== null && ($now - (float) (new \DateTimeImmutable($last))->format('U.u')) * 1000 < $entry->task['intervalMs']) {
                    continue;
                }
                $this->execute($name);
            }

            return $this->getAllStatuses();
        } finally {
            $this->sweeping = false;
        }
    }

    private function current(string $name, object $entry): bool
    {
        return ($this->tasks[$name] ?? null) === $entry;
    }
}
