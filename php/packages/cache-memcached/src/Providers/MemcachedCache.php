<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Memcached;

final class MemcachedCache extends Cache
{
    /** @param Closure():Memcached $connect */
    public function __construct(Closure $connect, string $prefix = 'molecule:')
    {
        parent::__construct(static fn (): Memcached => $connect(), $prefix);
    }
}
