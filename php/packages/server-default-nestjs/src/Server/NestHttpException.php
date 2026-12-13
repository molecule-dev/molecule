<?php

declare(strict_types=1);

namespace Molecule\Server;

use RuntimeException;

final class NestHttpException extends RuntimeException
{
    public function __construct(
        private readonly mixed $responsePayload,
        private readonly int $statusCode,
    ) {
        parent::__construct(is_string($responsePayload) ? $responsePayload : 'Http Exception', $statusCode);
    }

    public function getStatus(): int
    {
        return $this->statusCode;
    }

    public function getResponse(): mixed
    {
        return $this->responsePayload;
    }
}
