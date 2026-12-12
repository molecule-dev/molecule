<?php

declare(strict_types=1);

namespace Molecule\Providers;

final class SesConfigurationError extends \RuntimeException
{
    public int $status = 503;

    public string $errorKey = 'config.notConfigured';

    public function __construct()
    {
        parent::__construct('AWS SES credentials are required for email delivery.');
    }
}
