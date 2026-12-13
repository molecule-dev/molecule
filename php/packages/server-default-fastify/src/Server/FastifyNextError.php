<?php

declare(strict_types=1);

namespace Molecule\Server;

use RuntimeException;

final class FastifyNextError extends RuntimeException
{
    public function __construct(public readonly mixed $error)
    {
        parent::__construct('Forwarded error');
    }
}
