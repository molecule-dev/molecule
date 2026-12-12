<?php

declare(strict_types=1);

namespace Molecule\Providers;

final class PushServiceError extends \RuntimeException
{
    /** @param array<string,string> $headers */
    public function __construct(public readonly int $statusCode, public readonly array $headers = [], public readonly string $body = '')
    {
        parent::__construct("The push service answered $statusCode".(in_array($statusCode, [404, 410], true) ? ': the subscription is gone; delete it.' : '.'), $statusCode);
    }
}
