<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HttpClient;

final class FetchClient extends HttpClient
{
    protected function fetchMode(): bool
    {
        return true;
    }
}
