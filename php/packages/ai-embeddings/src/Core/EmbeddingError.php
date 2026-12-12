<?php

declare(strict_types=1);

namespace Molecule\Core;

final class EmbeddingError extends \RuntimeException
{
    public function __construct(string $message, public readonly ?int $status = null, public readonly ?string $errorKey = null, public readonly ?int $retryAfterSeconds = null)
    {
        parent::__construct($message, $status ?? 0);
    }
}
