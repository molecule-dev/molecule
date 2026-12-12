<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Redis;

final class RedisCache extends Cache
{
    /** @param Closure():Redis $connect */
    public function __construct(Closure $connect, string $prefix = 'molecule:')
    {
        parent::__construct(static fn (): Redis => $connect(), $prefix);
    }
}
