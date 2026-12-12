<?php

declare(strict_types=1);

namespace Molecule\Middleware;

final class ExpressCookies extends CookieAdapter
{
    protected function stripsQuotes(): bool
    {
        return true;
    }
}
