<?php

declare(strict_types=1);

namespace Molecule\Utilities;

/**
 * Pluggable backend contract for video render-job status tracking.
 */
interface VideoJobStore
{
    /** @return array<string,mixed>|null */
    public function get(string $jobId): ?array;

    /** @param array<string,mixed> $status */
    public function set(string $jobId, array $status): void;

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>
     */
    public function patch(string $jobId, array $patch): array;

    public function delete(string $jobId): void;
}
