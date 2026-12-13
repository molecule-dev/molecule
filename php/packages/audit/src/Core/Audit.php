<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Audit extends Service
{
    protected function category(): string
    {
        return 'audit';
    }

    protected function missing(): string
    {
        return "Audit provider not configured. Bond one first using bond('audit', provider).";
    }

    public function log(mixed $entry): mixed
    {
        return $this->forward('log', $entry);
    }

    public function query(mixed $options): mixed
    {
        return $this->forward('query', $options);
    }

    public function auditExport(mixed $options, mixed $format): mixed
    {
        return $this->forward('export', $options, $format);
    }
}
