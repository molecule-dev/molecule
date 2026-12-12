<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;
use Throwable;

final readonly class Activity
{
    public function __construct(private Bonds $bonds) {}

    public function setSink(ActivitySink $sink): void
    {
        $this->bonds->bond('activity-sink', $sink);
    }

    public function getSink(): ?ActivitySink
    {
        return $this->bonds->get('activity-sink');
    }

    public function hasSink(): bool
    {
        return $this->bonds->isBonded('activity-sink');
    }

    /** @param array<string,mixed> $event */
    public function record(array $event): void
    {
        try {
            $this->getSink()?->record($event);
        } catch (Throwable $error) {
            $this->bonds->get('logger')?->warn('Activity sink failed to record event; continuing (best-effort)', ['eventId' => $event['id'], 'eventType' => $event['type'], 'error' => $error]);
        }
    }
}
