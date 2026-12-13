<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;
use Throwable;

final class AgentMailInboundApiError extends RuntimeException
{
    public readonly int $statusCode;

    public readonly ?string $errorCode;

    public readonly ?string $errorName;

    public readonly ?string $fix;

    public readonly ?int $retryAfterSeconds;

    /**
     * @param  array{
     *   statusCode:int,
     *   code?:?string,
     *   errorName?:?string,
     *   fix?:?string,
     *   retryAfterSeconds?:?int
     * }  $details
     */
    public function __construct(string $message, array $details, ?Throwable $previous = null)
    {
        parent::__construct($message, 0, $previous);
        $this->statusCode = $details['statusCode'];
        $this->errorCode = $details['code'] ?? null;
        $this->errorName = $details['errorName'] ?? null;
        $this->fix = $details['fix'] ?? null;
        $this->retryAfterSeconds = $details['retryAfterSeconds'] ?? null;
    }
}
