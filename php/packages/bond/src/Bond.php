<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Support\Facades\Facade;

/** @mixin Bonds */
final class Bond extends Facade
{
    protected static function getFacadeAccessor(): string
    {
        return Bonds::class;
    }
}
