<?php

declare(strict_types=1);

namespace Molecule\Core;

final class EncryptionStreamError extends \RuntimeException
{
    public function __construct(public readonly string $reason, string $message)
    {
        parent::__construct($message);
    }
}
