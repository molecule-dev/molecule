<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;
use Throwable;

final class FlyApiError extends RuntimeException
{
    public function __construct(
        public readonly string $method,
        public readonly string $path,
        public readonly int $status,
        public readonly string $body,
        ?Throwable $previous = null,
    ) {
        parent::__construct(
            sprintf('Fly API %s %s: %d %s', $method, $path, $status, $body),
            $status,
            $previous,
        );
    }
}
