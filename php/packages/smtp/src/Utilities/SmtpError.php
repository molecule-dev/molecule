<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use RuntimeException;
use Throwable;

/**
 * Error thrown by {@see SmtpClient} methods with a stable machine-readable error code.
 *
 * Error codes:
 * - `invalid-config`
 * - `connection-failed`
 * - `auth-failed`
 * - `tls-required`
 * - `send-failed`
 * - `timeout`
 * - `disconnected`
 */
final class SmtpError extends RuntimeException
{
    public function __construct(
        public readonly string $errorCode,
        string $message,
        public readonly ?int $responseCode = null,
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }
}
