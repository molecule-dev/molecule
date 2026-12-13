<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;
use Throwable;

/**
 * Typed error thrown by `RelayClient` for relay protocol, policy, redirect, or config failures.
 */
final class RelayError extends RuntimeException
{
    public readonly string $errorCode;

    /** @var array<string,mixed>|null */
    public ?array $request = null;

    /** @var array<string,mixed>|null */
    public ?array $response = null;

    public bool $isAborted = false;

    public bool $isTimeout = false;

    public function __construct(
        public readonly string $kind,
        string $message,
        public readonly ?int $status = null,
        ?Throwable $previous = null,
    ) {
        $this->errorCode = 'RELAY_'.strtoupper($kind);
        parent::__construct($message, $status ?? 0, $previous);
    }
}
