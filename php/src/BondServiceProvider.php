<?php

declare(strict_types=1);

namespace Molecule;

use Illuminate\Support\ServiceProvider;

final class BondServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->app->singleton(Bonds::class);
    }
}
