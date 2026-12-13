<?php

declare(strict_types=1);

namespace Molecule\Core;

interface MonitoringProvider
{
    /** @return array<string,mixed> */
    public function runAll(): array;

    /** @return array<string,mixed>|null */
    public function getLatest(): ?array;
}
