<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Database\Query\Builder;
use Illuminate\Database\Query\Expression;
use Molecule\Core\SqlStore;

final class SqliteStore extends SqlStore
{
    protected string $driver { get => 'sqlite'; }

    protected function like(Builder $query, string $column, string $pattern): void
    {
        $query->where($column, 'like', new Expression("? ESCAPE '\\'"))->addBinding($pattern, 'where');
    }
}
