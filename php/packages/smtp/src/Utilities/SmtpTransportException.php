<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use RuntimeException;
use Throwable;

/**
 * Low-level transport error carrying an optional transport error code (e.g.
 * `EAUTH`, `ECONNECTION`, `ECONNREFUSED`, `ETIMEDOUT`, `ETLS`) and/or SMTP
 * numeric response code (e.g. `535`).
 */
final class SmtpTransportException extends RuntimeException
{
    public function __construct(
        string $message,
        public readonly ?string $transportCode = null,
        public readonly ?int $responseCode = null,
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }
}
