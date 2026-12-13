<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Scheduler extends Service
{
    protected function category(): string
    {
        return 'scheduler';
    }

    protected function missing(): string
    {
        return 'Scheduler provider not configured. Call setProvider() first.';
    }

    protected function required(): bool
    {
        return false;
    }

    public function getOptionalProvider(): ?object
    {
        return $this->hasProvider() ? $this->getProvider() : null;
    }

    public function schedule(mixed $task): void
    {
        $this->forward('schedule', $task);
    }

    public function unschedule(mixed $name): mixed
    {
        return $this->forward('unschedule', $name);
    }

    public function getStatus(mixed $name): mixed
    {
        return $this->forward('getStatus', $name);
    }

    public function getAllStatuses(): mixed
    {
        return $this->forward('getAllStatuses');
    }

    public function start(): void
    {
        $this->forward('start');
    }

    public function stop(): void
    {
        $this->forward('stop');
    }
}
