<?php

declare(strict_types=1);

namespace Molecule\Resources;

use RuntimeException;

/**
 * Domain error carrying a machine-readable workspace error code.
 */
final class WorkspaceError extends RuntimeException
{
    public function __construct(public readonly string $errorCode)
    {
        parent::__construct($errorCode);
    }
}
