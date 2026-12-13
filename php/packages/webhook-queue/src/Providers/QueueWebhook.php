<?php

declare(strict_types=1);

namespace Molecule\Providers;

final class QueueWebhook extends HttpWebhook
{
    /** @var list<array<string,mixed>> */
    private array $pending = [];

    private bool $scheduled = false;

    protected function queued(): bool
    {
        return true;
    }

    protected function submit(array $jobs): array
    {
        if ($jobs && ! $this->scheduled) {
            $this->scheduled = true;
            register_shutdown_function($this->drain(...));
        }
        array_push($this->pending, ...$jobs);

        return array_map(static fn ($job) => ['webhookId' => $job['webhookId'], 'deliveryId' => $job['id'], 'status' => 202, 'success' => true, 'duration' => 0], $jobs);
    }

    public function drain(): void
    {
        while ($this->pending) {
            $jobs = $this->pending;
            $this->pending = [];
            $this->runJobs($jobs, $this->config['concurrency'] ?? 10);
        }
    }
}
