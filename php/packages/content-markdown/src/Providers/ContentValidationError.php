<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class ContentValidationError extends RuntimeException
{
    public readonly string $errorCode;

    public function __construct(
        public readonly string $path,
        public readonly string $reason,
        public readonly ?int $lineNumber = null,
    ) {
        $where = $lineNumber !== null ? "{$path}:{$lineNumber}" : $path;
        parent::__construct("{$where}: {$reason}");
        $this->errorCode = 'CONTENT_VALIDATION';
    }
}
