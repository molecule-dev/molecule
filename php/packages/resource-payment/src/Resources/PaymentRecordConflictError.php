<?php

declare(strict_types=1);

namespace Molecule\Resources;

use RuntimeException;
use Throwable;

/**
 * Thrown by PaymentResource::store when inserting a payment record violates
 * UNIQUE(platformKey, transactionId) (replay guard, first-claim-wins).
 */
final class PaymentRecordConflictError extends RuntimeException
{
    public function __construct(
        public readonly string $platformKey,
        public readonly string $transactionId,
        ?Throwable $previous = null,
    ) {
        parent::__construct(
            "Payment record already exists for {$platformKey} transaction {$transactionId}",
            0,
            $previous,
        );
    }
}
