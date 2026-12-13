<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\SqlArchive;

final readonly class MysqlArchive extends SqlArchive
{
    /** @param \Closure(string):mixed $resolve */
    public function __construct(\Closure $resolve)
    {
        parent::__construct('mysql', $resolve);
    }

    protected function connection(string $source): array
    {
        return self::parseConnection($source);
    }

    /** @return array{database:string,args?:list<string>,env:array<string,string>} */
    public static function parseConnection(string $url): array
    {
        $p = self::parse($url, 'MySQL');
        $database = $p['database'];
        $args = [];
        $env = [];
        foreach (['host', 'port', 'user'] as $key) {
            if (isset($p[$key])) {
                $args[] = "--$key=".$p[$key];
            }
        }
        if (isset($p['pass'])) {
            $env['MYSQL_PWD'] = $p['pass'];
        }

        return compact('database', 'args', 'env');
    }

    protected function command(array $connection, bool $restore): array
    {
        $db = $connection['database'];
        $args = $connection['args'] ?? [];

        return $restore ? ['mysql', ...$args, '--', $db] : ['mysqldump', ...$args, '--single-transaction', '--routines', '--triggers', '--events', '--no-tablespaces', '--', $db];
    }
}
