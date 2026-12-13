<?php

declare(strict_types=1);

namespace Molecule\Core;

use PDO;
use RuntimeException;

final class PgSessions
{
    public static function open(#[\SensitiveParameter] ?string $url = null): PDO
    {
        $url ??= getenv('DATABASE_URL') ?: '';
        $parts = parse_url($url);
        if (! isset($parts['host'],$parts['path']) || ! in_array($parts['scheme'] ?? '', ['postgres', 'postgresql'], true)) {
            throw new RuntimeException('A PostgreSQL DATABASE_URL is required.');
        }
        $host = $parts['host'];
        $name = rawurldecode(ltrim($parts['path'], '/'));
        if (preg_match('/[;\x00-\x20]/', $host.$name)) {
            throw new RuntimeException('Invalid PostgreSQL connection parameters.');
        }
        $dsn = 'pgsql:host='.$host.';port='.($parts['port'] ?? 5432).';dbname='.$name.';connect_timeout=10';
        parse_str($parts['query'] ?? '', $params);
        if (isset($params['sslmode']) && in_array($params['sslmode'], ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'], true)) {
            $dsn .= ';sslmode='.$params['sslmode'];
        }

        return new PDO($dsn, rawurldecode($parts['user'] ?? ''), rawurldecode($parts['pass'] ?? ''), [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_PERSISTENT => false]);
    }
}
