<?php

declare(strict_types=1);

namespace Molecule\Middleware;

final class FastifyCors extends CorsAdapter
{
    protected function requireExplicitOrigin(): bool
    {
        return true;
    }

    protected function defaults(): array
    {
        return $_ENV + getenv();
    }
}
