<?php

declare(strict_types=1);

namespace Molecule\Providers;

final class BraveWebSearchError extends \RuntimeException
{
    public function __construct(string $message, public readonly int $status)
    {
        parent::__construct($message, $status);
    }
}
