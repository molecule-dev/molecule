<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Reporting extends Service
{
    protected function category(): string
    {
        return 'reporting';
    }

    protected function missing(): string
    {
        return 'Reporting provider not configured. Call setProvider() first.';
    }

    public function aggregate(mixed $query): mixed
    {
        return $this->forward('aggregate', $query);
    }

    public function timeSeries(mixed $query): mixed
    {
        return $this->forward('timeSeries', $query);
    }

    public function exportReport(mixed $query, mixed $format): mixed
    {
        return $this->forward('export', $query, $format);
    }

    public function scheduleReport(mixed $report): mixed
    {
        return $this->forward('schedule', $report);
    }

    public function cancelSchedule(mixed $scheduleId): mixed
    {
        return $this->forward('cancelSchedule', $scheduleId);
    }
}
