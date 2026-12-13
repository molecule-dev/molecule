<?php

declare(strict_types=1);

namespace Molecule\Middleware;

final class HonoCors extends CorsAdapter
{
    protected function requireExplicitOrigin(): bool
    {
        return true;
    }
}
