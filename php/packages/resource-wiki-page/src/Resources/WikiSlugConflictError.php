<?php

declare(strict_types=1);

namespace Molecule\Resources;

use RuntimeException;

/**
 * Thrown when a wiki page slug is already used within the same space.
 */
final class WikiSlugConflictError extends RuntimeException
{
    public function __construct()
    {
        parent::__construct('A page already uses this slug');
    }
}
