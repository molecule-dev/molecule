<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Cron extends Service
{
    protected function category(): string
    {
        return 'cron';
    }

    protected function missing(): string
    {
        return "Cron provider not configured. Bond one first using bond('cron', provider).";
    }

    public function schedule(mixed $name, mixed $cron, mixed $handler, mixed $options = null): mixed
    {
        return $this->forward('schedule', $name, $cron, $handler, $options);
    }

    public function cancel(mixed $jobId): mixed
    {
        return $this->forward('cancel', $jobId);
    }

    public function list(): mixed
    {
        return $this->forward('list');
    }

    public function pause(mixed $jobId): mixed
    {
        return $this->forward('pause', $jobId);
    }

    public function resume(mixed $jobId): mixed
    {
        return $this->forward('resume', $jobId);
    }

    public function runNow(mixed $jobId): mixed
    {
        return $this->forward('runNow', $jobId);
    }

    public function close(): void
    {
        if (! is_callable([$this->getProvider(), 'close'])) {
            return;
        }
        $this->forward('close');
    }
}
