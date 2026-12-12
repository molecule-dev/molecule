<?php

declare(strict_types=1);

namespace Molecule\Contracts;

interface PasswordRangeCache
{
    public function get(string $key): ?string;

    public function set(string $key, string $body, int $ttlMs): void;
}
