<?php

declare(strict_types=1);

namespace Molecule\Middleware;

final class ExpressCors extends CorsAdapter
{
    protected function requireExplicitOrigin(): bool
    {
        return false;
    }

    protected function defaults(): array
    {
        return $_ENV + getenv();
    }
}
