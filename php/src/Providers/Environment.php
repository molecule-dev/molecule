<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Support\Env;

final class Environment implements Secrets
{
    public function get(string $key): ?string
    {
        return Env::getRepository()->get($key);
    }

    /** @param list<string> $keys
     * @return array<string,string|null>
     */
    public function getMany(array $keys): array
    {
        return array_combine($keys, array_map($this->get(...), $keys));
    }

    public function isAvailable(): bool
    {
        return true;
    }
}
