<?php

declare(strict_types=1);

namespace Molecule\Providers;

class CoinHttpError extends \RuntimeException
{
    public function __construct(string $name, public readonly int $status, public readonly ?int $retryAfterSeconds = null)
    {
        parent::__construct($status === 429 ? "$name API rate limit exceeded (HTTP 429)" : "$name API request failed with status $status", $status);
    }
}
