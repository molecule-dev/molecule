<?php

declare(strict_types=1);

namespace Molecule\Core;

use RangeException;
use Revolt\EventLoop;

abstract class Tasks
{
    /** @var array<string,object{task:array{name:string,handler:callable,intervalMs:int,enabled?:bool},status:array<string,mixed>,timer:?string,stagger:?string}&\stdClass> */
    protected array $tasks = [];

    /** @var array<string,bool> */
    private array $active = [];

    protected bool $started = false;

    private int $index = 0;

    public function __construct(private readonly int $staggerMs = 2000)
    {
        if ($staggerMs < 0) {
            throw new RangeException('The scheduler stagger must be nonnegative and finite');
        }
    }

    protected function driven(): bool
    {
        return false;
    }

    protected function timestamp(int $offset = 0): string
    {
        $now = (int) floor(microtime(true) * 1000) + $offset;

        return gmdate('Y-m-d\TH:i:s', intdiv($now, 1000)).sprintf('.%03dZ', $now % 1000);
    }

    /** @param array{name:string,handler:callable,intervalMs:int,enabled?:bool} $task */
    public function schedule(array $task): void
    {
        if (! $this->driven() && $task['intervalMs'] <= 0) {
            throw new RangeException('A scheduled task interval must be positive and finite');
        }
        $name = $task['name'];
        if (isset($this->tasks[$name])) {
            $this->cancel($this->tasks[$name]);
        }
        $status = ['name' => $name, 'lastRunAt' => null, 'nextRunAt' => null, 'isRunning' => false, 'lastError' => null, 'durationMs' => null, 'totalRuns' => 0, 'totalFailures' => 0, 'lastSuccessAt' => null, 'enabled' => $task['enabled'] ?? true];
        $this->tasks[$name] = (object) ['task' => $task, 'status' => $status, 'timer' => null, 'stagger' => null];
        if ($this->started && $status['enabled'] && ! $this->driven()) {
            $this->arm($name);
        }
    }

    public function unschedule(string $name): bool
    {
        if (! isset($this->tasks[$name])) {
            return false;
        }
        $this->cancel($this->tasks[$name]);
        unset($this->tasks[$name]);

        return true;
    }

    private function cancel(\stdClass $entry): void
    {
        foreach (['timer', 'stagger'] as $key) {
            if ($entry->$key !== null) {
                EventLoop::cancel($entry->$key);
                $entry->$key = null;
            }
        }
        $entry->status['nextRunAt'] = null;
    }

    /** @return array<string,mixed>|null */
    public function getStatus(string $name): ?array
    {
        return $this->tasks[$name]->status ?? null;
    }

    /** @return list<array<string,mixed>> */
    public function getAllStatuses(): array
    {
        return array_values(array_map(static fn ($entry) => $entry->status, $this->tasks));
    }

    protected function exclusive(string $name, int $interval, callable $handler): void
    {
        $handler();
    }

    protected function execute(string $name): void
    {
        if (isset($this->active[$name]) || ! isset($this->tasks[$name])) {
            return;
        }
        $entry = $this->tasks[$name];
        $this->active[$name] = true;
        $entry->status['isRunning'] = true;
        $ran = false;
        $start = hrtime(true);
        try {
            $this->exclusive($name, $entry->task['intervalMs'], function () use ($entry, &$ran): void {
                $ran = true;
                ($entry->task['handler'])();
                $entry->status['lastError'] = null;
                $entry->status['lastSuccessAt'] = $this->timestamp();
            });
        } catch (\Throwable $error) {
            $entry->status['lastError'] = $this->driven() ? ($error instanceof \TypeError ? 'TypeError' : 'Error') : $error->getMessage();
            $entry->status['totalFailures']++;
        } finally {
            unset($this->active[$name]);
            $entry->status['isRunning'] = false;
            if ($ran) {
                $entry->status['durationMs'] = intdiv(hrtime(true) - $start, 1000000);
                $entry->status['totalRuns']++;
                $entry->status['lastRunAt'] = $this->timestamp();
            }
        }
    }

    private function arm(string $name): void
    {
        $entry = $this->tasks[$name];
        $enabled = count(array_filter($this->tasks, static fn ($item) => $item->status['enabled']));
        $delay = ($this->index++ % max(1, $enabled)) * $this->staggerMs;
        $interval = $entry->task['intervalMs'];
        $entry->status['nextRunAt'] = $this->timestamp($delay);
        $tick = function () use ($entry, $name, $interval): void {
            if (! $this->started || ($this->tasks[$name] ?? null) !== $entry) {
                return;
            }
            $entry->status['nextRunAt'] = $this->timestamp($interval);
            $this->execute($name);
        };
        $entry->stagger = EventLoop::delay($delay / 1000, function () use ($tick, $entry, $interval, $name): void {
            $entry->stagger = null;
            $tick();
            if ($this->started && ($this->tasks[$name] ?? null) === $entry) {
                $entry->timer = EventLoop::repeat($interval / 1000, $tick);
                EventLoop::unreference($entry->timer);
            }
        });
        EventLoop::unreference($entry->stagger);
    }

    public function start(): void
    {
        if ($this->started) {
            return;
        }
        $this->started = true;
        $this->index = 0;
        if (! $this->driven()) {
            foreach ($this->tasks as $name => $entry) {
                if ($entry->status['enabled']) {
                    $this->arm($name);
                }
            }
        }
    }

    public function stop(): void
    {
        $this->started = false;
        foreach ($this->tasks as $entry) {
            $this->cancel($entry);
        }
    }
}
