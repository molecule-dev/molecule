<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class ImportExport extends Service
{
    protected function category(): string
    {
        return 'import-export';
    }

    protected function missing(): string
    {
        return "ImportExport provider not configured. Bond one first using bond('import-export', provider).";
    }

    public function importCSV(mixed $table, mixed $data, mixed $options = null): mixed
    {
        return $this->forward('importCSV', $table, $data, $options);
    }

    public function importJSON(mixed $table, mixed $data, mixed $options = null): mixed
    {
        return $this->forward('importJSON', $table, $data, $options);
    }

    public function exportCSV(mixed $table, mixed $query = null): mixed
    {
        return $this->forward('exportCSV', $table, $query);
    }

    public function exportJSON(mixed $table, mixed $query = null): mixed
    {
        return $this->forward('exportJSON', $table, $query);
    }

    public function exportExcel(mixed $table, mixed $query = null): mixed
    {
        return $this->forward('exportExcel', $table, $query);
    }

    public function getJobStatus(mixed $jobId): mixed
    {
        return $this->forward('getJobStatus', $jobId);
    }
}
