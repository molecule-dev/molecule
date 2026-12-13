<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class PolygonEquityPricesException extends RuntimeException
{
    public const string RATE_LIMITED = 'RATE_LIMITED';

    public const string MISSING_API_KEY = 'MISSING_API_KEY';

    public const string UPSTREAM_ERROR = 'UPSTREAM_ERROR';

    /** @var array{code:string,retryAfterSeconds?:int} */
    public readonly array $cause;

    public function __construct(
        string $message,
        public readonly string $errorCode,
        public readonly ?int $retryAfterSeconds = null,
        int $code = 0,
    ) {
        $cause = ['code' => $errorCode];
        if ($retryAfterSeconds !== null) {
            $cause['retryAfterSeconds'] = $retryAfterSeconds;
        }
        $this->cause = $cause;
        parent::__construct($message, $code);
    }
}
