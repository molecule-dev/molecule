<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\SqlArchive;

final readonly class SqliteArchive extends SqlArchive
{
    /** @param \Closure(string):mixed $resolve */
    public function __construct(\Closure $resolve)
    {
        parent::__construct('sqlite', $resolve);
    }

    protected function connection(string $source): array
    {
        return ['database' => $source, 'env' => []];
    }

    protected function command(array $connection, bool $restore): array
    {
        $db = $connection['database'];

        return $restore ? ['sqlite3', '--', $db] : ['sqlite3', '--', $db, '.dump'];
    }
}
