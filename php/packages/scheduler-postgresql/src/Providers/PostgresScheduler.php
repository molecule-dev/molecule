<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\Tasks;

final class PostgresScheduler extends Tasks
{
    private ?PostgresTaskLock $lock = null;

    private int $pending = 0;

    private bool $closing = false;

    public function __construct(int $staggerMs = 2000, #[\SensitiveParameter] private readonly ?string $connectionString = null, private readonly int $lockClassId = 8675311, private readonly bool $runUncoordinatedOnLockError = false)
    {
        parent::__construct($staggerMs);
    }

    protected function exclusive(string $name, int $interval, callable $handler): void
    {
        $this->lock ??= new PostgresTaskLock($this->connectionString, $this->lockClassId, $this->runUncoordinatedOnLockError);
        $this->pending++;
        try {
            $this->lock->runExclusive($name, $handler, ['holdMs' => max(0, $interval - max(1, min(250, intdiv($interval, 10))))]);
        } finally {
            $this->pending--;
            if ($this->closing && $this->pending === 0) {
                $this->cleanup();
            }
        }
    }

    private function cleanup(): void
    {
        $this->lock?->close();
        $this->lock = null;
        $this->closing = false;
    }

    public function stop(): void
    {
        parent::stop();
        if (! $this->pending) {
            $this->cleanup();
        } else {
            $this->closing = true;
        }
    }
}
