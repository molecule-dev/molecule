<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class StripeApiError extends RuntimeException
{
    /** @param array<string,mixed>|null $paymentIntent */
    public function __construct(
        string $message,
        public readonly int $status,
        public readonly ?string $stripeType = null,
        public readonly ?string $stripeCode = null,
        public readonly ?string $declineCode = null,
        public readonly ?array $paymentIntent = null,
    ) {
        parent::__construct($message);
    }
}
