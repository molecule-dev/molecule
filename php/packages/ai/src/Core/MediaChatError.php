<?php

declare(strict_types=1);

namespace Molecule\Core;

final class MediaChatError extends \RuntimeException
{
    public function __construct(string $message, public readonly ?string $errorKey = null)
    {
        parent::__construct($message);
    }
}
