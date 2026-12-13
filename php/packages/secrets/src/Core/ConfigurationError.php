<?php

declare(strict_types=1);

namespace Molecule\Core;

final class ConfigurationError extends \RuntimeException
{
    public readonly int $statusCode;

    public readonly string $errorKey;

    public function __construct(string $message)
    {
        parent::__construct($message);
        $this->statusCode = 503;
        $this->errorKey = 'config.notConfigured';
    }
}
