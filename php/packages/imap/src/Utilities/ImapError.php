<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use RuntimeException;
use Throwable;

/**
 * Error thrown by {@see ImapClient} operations with a stable error code.
 *
 * Error codes:
 * - `auth-failed`
 * - `connection-failed`
 * - `folder-not-found`
 * - `message-not-found`
 * - `not-connected`
 * - `no-folder-selected`
 * - `protocol-error`
 */
final class ImapError extends RuntimeException
{
    public function __construct(
        public readonly string $errorCode,
        string $message,
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }
}
