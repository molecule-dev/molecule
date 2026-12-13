<?php

declare(strict_types=1);

namespace Molecule\Resources;

use RuntimeException;

/**
 * Expected error raised by PaymentMethodResource operations.
 */
final class PaymentMethodError extends RuntimeException
{
    public readonly string $errorKey;

    public function __construct(
        public readonly int $statusCode,
        string $key,
        string $message,
    ) {
        parent::__construct($message);
        $this->errorKey = "paymentMethod.error.{$key}";
    }
}
