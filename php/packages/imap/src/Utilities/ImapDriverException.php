<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use RuntimeException;
use Throwable;

/**
 * Low-level IMAP driver error carrying optional protocol flags inspected by
 * {@see ImapClient} to distinguish auth/mailbox failures from generic errors.
 */
final class ImapDriverException extends RuntimeException
{
    public function __construct(
        string $message,
        public readonly ?string $driverCode = null,
        public readonly ?string $serverResponseCode = null,
        public readonly bool $authenticationFailed = false,
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }
}
