<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class AmadeusHotelsError extends RuntimeException
{
    public function __construct(
        public readonly string $errorCode,
        string $message,
    ) {
        parent::__construct($message);
    }
}
