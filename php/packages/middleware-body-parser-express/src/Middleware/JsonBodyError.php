<?php

declare(strict_types=1);

namespace Molecule\Middleware;

final class JsonBodyError extends \RuntimeException
{
    public readonly string $errorKey;

    public function __construct(public readonly int $statusCode)
    {
        $this->errorKey = $statusCode === 413 ? 'middleware.error.payloadTooLarge' : 'middleware.error.badRequest';
        parent::__construct($statusCode === 413 ? 'The request is too large.' : 'Bad request.', $statusCode);
    }
}
