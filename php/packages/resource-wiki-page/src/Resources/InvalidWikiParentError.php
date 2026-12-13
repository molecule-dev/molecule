<?php

declare(strict_types=1);

namespace Molecule\Resources;

use RuntimeException;

/**
 * Thrown when a proposed wiki page parent is missing, in another space, or creates a cycle.
 */
final class InvalidWikiParentError extends RuntimeException
{
    public function __construct()
    {
        parent::__construct('Invalid wiki page parent');
    }
}
