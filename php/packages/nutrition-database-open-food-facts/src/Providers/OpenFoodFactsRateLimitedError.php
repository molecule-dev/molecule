<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class OpenFoodFactsRateLimitedError extends RuntimeException
{
    public const RATE_LIMITED = 'RATE_LIMITED';

    public readonly string $errorCode;

    public function __construct(
        string $message,
        public readonly ?int $retryAfterSeconds = null,
    ) {
        parent::__construct($message);
        $this->errorCode = self::RATE_LIMITED;
    }
}
