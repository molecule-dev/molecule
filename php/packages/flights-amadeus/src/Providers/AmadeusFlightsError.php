<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class AmadeusFlightsError extends RuntimeException
{
    public function __construct(
        public readonly string $errorCode,
        string $message,
        public readonly ?int $status = null,
        public readonly ?int $retryAfterSeconds = null,
        public readonly ?string $offerId = null,
    ) {
        parent::__construct($message);
    }
}
