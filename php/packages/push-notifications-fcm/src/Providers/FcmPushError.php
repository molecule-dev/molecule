<?php

declare(strict_types=1);

namespace Molecule\Providers;

final class FcmPushError extends \RuntimeException
{
    public function __construct(string $message, public readonly int $statusCode, public readonly string $body, public readonly ?string $fcmErrorCode = null)
    {
        parent::__construct($message, $statusCode);
    }
}
