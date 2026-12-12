<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class S3DeployTargetError extends RuntimeException
{
    public function __construct(
        string $message,
        public readonly string $errorCode,
    ) {
        parent::__construct($message);
    }
}
