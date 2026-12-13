<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class RevenueCatApiError extends RuntimeException
{
    public function __construct(
        string $message,
        public readonly int $status,
        public readonly ?string $apiCode = null,
    ) {
        parent::__construct($message);
    }
}
