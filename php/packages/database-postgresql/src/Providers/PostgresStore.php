<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Database\Query\Builder;
use Illuminate\Database\Query\Expression;
use Molecule\Core\SqlStore;

final class PostgresStore extends SqlStore
{
    protected string $driver { get => 'pgsql'; }

    protected function like(Builder $query, string $column, string $pattern): void
    {
        $query->where($column, 'ilike', new Expression("? ESCAPE '\\'"))->addBinding($pattern, 'where');
    }
}
