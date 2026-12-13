<?php

declare(strict_types=1);

namespace Molecule\Utilities;

/**
 * Pluggable backend contract for audio render-job status tracking.
 */
interface AudioJobStore
{
    /** @param array<string,mixed> $job */
    public function register(array $job): void;

    /** @return array<string,mixed>|null */
    public function get(string $jobId): ?array;

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function update(string $jobId, array $patch): ?array;

    public function reset(): void;

    /** @return list<string> */
    public function ids(): array;

    public function remove(string $jobId): void;
}
