<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

/**
 * Internal sanitized HTTP failure marker for Google Calendar requests.
 */
final class GoogleCalendarHttpException extends RuntimeException
{
    public function __construct(
        public readonly ?int $status = null,
        public readonly ?string $errorCode = null,
        string $message = 'HTTP request failed',
    ) {
        parent::__construct($message, $status ?? 0);
    }
}
