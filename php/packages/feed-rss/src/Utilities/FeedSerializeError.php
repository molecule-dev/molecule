<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use RuntimeException;

final class FeedSerializeError extends RuntimeException
{
    public function __construct(string $message, public readonly ?string $format = null)
    {
        parent::__construct($message);
    }
}
