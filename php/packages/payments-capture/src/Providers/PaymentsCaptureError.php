<?php

declare(strict_types=1);

namespace Molecule\Providers;

final class PaymentsCaptureError extends \RuntimeException
{
    public readonly int $statusCode;

    public function __construct(public readonly string $errorKey, string $message)
    {
        $this->statusCode = match ($errorKey) {
            'payments.capture.unsupported' => 501,'payments.capture.notFound' => 404,default => 409
        };
        parent::__construct($message);
    }
}
