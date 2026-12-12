<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

/**
 * Internal sanitized HTTP failure marker for Microsoft Calendar requests.
 */
final class MicrosoftCalendarHttpException extends RuntimeException
{
    public function __construct(
        public readonly ?int $status = null,
        public readonly ?string $errorCode = null,
        string $message = 'HTTP request failed',
    ) {
        parent::__construct($message, $status ?? 0);
    }
}
