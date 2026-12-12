<?php

declare(strict_types=1);

namespace Molecule\Core;

final class HostedServiceError extends \RuntimeException
{
    public function __construct(string $message, public readonly int $status, public readonly ?string $errorKey = null, public readonly ?int $retryAfterSeconds = null)
    {
        parent::__construct($message, $status);
    }
}
