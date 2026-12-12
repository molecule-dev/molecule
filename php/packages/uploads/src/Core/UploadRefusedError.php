<?php

declare(strict_types=1);

namespace Molecule\Core;

final class UploadRefusedError extends \RuntimeException
{
    /** @param array<string,string|int> $values */
    public function __construct(public readonly string $errorKey, string $message, public readonly int $status = 415, public readonly array $values = [])
    {
        parent::__construct($message, $status);
    }
}
