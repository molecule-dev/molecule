<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class PayPalApiError extends RuntimeException
{
    public function __construct(
        public readonly int $status,
        string $message,
        public readonly ?string $paypalName = null,
        public readonly ?string $debugId = null,
    ) {
        parent::__construct($message);
    }
}
