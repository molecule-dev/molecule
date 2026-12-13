<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use RuntimeException;

final class FastifyBodyError extends RuntimeException
{
    public readonly string $errorKey;

    public function __construct(public readonly int $statusCode, ?string $errorKey = null, ?string $message = null)
    {
        $this->errorKey = $errorKey ?? ($statusCode === 413 ? 'middleware.error.payloadTooLarge' : 'middleware.error.badRequest');
        parent::__construct($message ?? ($statusCode === 413 ? 'The request is too large.' : 'Bad request.'), $statusCode);
    }
}
