<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class JoinedInstanceError extends RuntimeException
{
    public function __construct(string $dataDir)
    {
        parent::__construct(
            "the PGlite data directory {$dataDir} is already open in this process, so the archived database cannot be loaded into it. End the pools using it and restore again.",
        );
    }
}
