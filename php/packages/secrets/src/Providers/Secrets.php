<?php

declare(strict_types=1);

namespace Molecule\Providers;

interface Secrets
{
    public function get(string $key): ?string;

    /** @param list<string> $keys
     * @return array<string,string|null>
     */
    public function getMany(array $keys): array;

    public function isAvailable(): bool;
}
