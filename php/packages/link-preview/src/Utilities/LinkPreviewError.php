<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use RuntimeException;
use Throwable;

final class LinkPreviewError extends RuntimeException
{
    public function __construct(
        public readonly string $errorCode,
        string $message,
        public readonly string $url,
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }
}
