<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\SqlArchive;

final readonly class PostgresqlArchive extends SqlArchive
{
    /** @param \Closure(string):mixed $resolve */
    public function __construct(\Closure $resolve)
    {
        parent::__construct('postgresql', $resolve);
    }

    protected function connection(string $source): array
    {
        return self::parseConnection($source);
    }

    /** @return array{database:string,args?:list<string>,env:array<string,string>} */
    public static function parseConnection(string $url): array
    {
        $p = self::parse($url, 'PostgreSQL');
        $database = $p['database'];
        $env = ['PGDATABASE' => $database];
        foreach (['host' => 'PGHOST', 'port' => 'PGPORT', 'user' => 'PGUSER', 'pass' => 'PGPASSWORD'] as $key => $var) {
            if (isset($p[$key])) {
                $env[$var] = $p[$key];
            }
        }

        return compact('database', 'env');
    }

    protected function command(array $connection, bool $restore): array
    {
        $db = $connection['database'];

        return $restore ? ['pg_restore', '--clean', '--if-exists', '--no-owner', '--no-privileges', '--dbname', $db] : ['pg_dump', '--format=custom', '--no-owner', '--no-privileges', '--', $db];
    }
}
