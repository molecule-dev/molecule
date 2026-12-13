<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class AmadeusTravelError extends RuntimeException
{
    public function __construct(
        public readonly string $errorCode,
        string $message,
        public readonly ?int $status = null,
    ) {
        parent::__construct($message);
    }
}
