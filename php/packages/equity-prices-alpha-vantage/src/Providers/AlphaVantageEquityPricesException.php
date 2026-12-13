<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class AlphaVantageEquityPricesException extends RuntimeException
{
    public const string RATE_LIMITED = 'RATE_LIMITED';

    public const string MISSING_API_KEY = 'MISSING_API_KEY';

    public const string UPSTREAM_ERROR = 'UPSTREAM_ERROR';

    /** @var array{code:string} */
    public readonly array $cause;

    public function __construct(
        string $message,
        public readonly string $errorCode,
        int $code = 0,
    ) {
        $this->cause = ['code' => $errorCode];
        parent::__construct($message, $code);
    }
}
