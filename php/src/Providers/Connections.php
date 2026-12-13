<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Support\Env;
use Memcached;
use Redis;
use RuntimeException;

final class Connections
{
    public static function redis(): Redis
    {
        $url = Env::getRepository()->get('REDIS_URL');
        $parts = $url ? parse_url($url) : [];
        if ($parts === false || ! in_array($parts['scheme'] ?? 'redis', ['redis', 'rediss'], true)) {
            throw new RuntimeException('Invalid Redis connection URL.');
        }
        $redis = new Redis;
        $host = $parts['host'] ?? env('REDIS_HOST', '127.0.0.1');
        if (($parts['scheme'] ?? '') === 'rediss') {
            $host = 'tls://'.$host;
        }
        $redis->connect($host, (int) ($parts['port'] ?? env('REDIS_PORT', 6379)), 5);
        $password = isset($parts['pass']) ? rawurldecode($parts['pass']) : env('REDIS_PASSWORD');
        if ($password !== null && $password !== '') {
            $redis->auth(! empty($parts['user']) ? [rawurldecode($parts['user']), $password] : $password);
        }
        $redis->select((int) ltrim($parts['path'] ?? (string) env('REDIS_DB', 0), '/'));

        return $redis;
    }

    public static function memcached(): Memcached
    {
        $client = new Memcached;
        $client->setOption(Memcached::OPT_COMPRESSION, false);
        $servers = env('MEMCACHED_SERVERS', env('MEMCACHED_HOST', '127.0.0.1').':'.env('MEMCACHED_PORT', 11211));
        foreach (explode(',', $servers) as $server) {
            $parts = parse_url('tcp://'.trim($server));
            if (! isset($parts['host'])) {
                throw new RuntimeException('Invalid Memcached server.');
            }
            $client->addServer($parts['host'], $parts['port'] ?? 11211);
        }

        return $client;
    }
}
