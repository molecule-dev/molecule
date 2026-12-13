<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class CloudRunApiError extends RuntimeException
{
    public function __construct(
        string $message,
        public readonly int $status,
        public readonly ?string $errorCode = null,
    ) {
        parent::__construct($message, $status);
    }
}
