<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;
use Throwable;

final class AgentRunError extends RuntimeException
{
    /**
     * @param  array<string,int>  $usage
     * @param  list<array<string,mixed>>  $steps
     */
    public function __construct(
        string $message,
        public readonly array $usage,
        public readonly array $steps,
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }
}
