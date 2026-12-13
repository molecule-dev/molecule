<?php

declare(strict_types=1);

namespace Molecule\Utilities;

/**
 * Resolves HTTP(S) proxy URLs from standard proxy environment variables
 * (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, case-insensitive)
 * matching `proxy-from-env` semantics, and memoizes proxy agent configs.
 */
final class ProxyAgent
{
    /** @var array<string,int> */
    private const array DEFAULT_PORTS = [
        'ftp' => 21,
        'gopher' => 70,
        'http' => 80,
        'https' => 443,
        'ws' => 80,
        'wss' => 443,
    ];

    /** @var array<string,ProxyAgentConfig> */
    private static array $cache = [];

    /** @param array<string,string>|null $env */
    public function __construct(private readonly ?array $env = null) {}

    /** @param array<string,string>|null $env */
    public static function getProxyUrl(string $targetUrl, ?array $env = null): ?string
    {
        $proxy = self::getProxyForUrl($targetUrl, $env);

        return $proxy !== '' ? $proxy : null;
    }

    /** @param array<string,string>|null $env */
    public static function shouldProxy(string $targetUrl, ?array $env = null): bool
    {
        return self::getProxyUrl($targetUrl, $env) !== null;
    }

    /**
     * @param  array{keepAlive?:bool}  $options
     * @param  array<string,string>|null  $env
     */
    public static function getProxyAgent(string $targetUrl, array $options = [], ?array $env = null): ?ProxyAgentConfig
    {
        $proxyUrl = self::getProxyUrl($targetUrl, $env);
        if ($proxyUrl === null) {
            return null;
        }

        $keepAlive = $options['keepAlive'] ?? true;
        $secure = str_starts_with($targetUrl, 'https:');
        $protocol = $secure ? 'https' : 'http';
        $key = $proxyUrl.'|'.$protocol.'|'.($keepAlive ? 'true' : 'false');

        if (isset(self::$cache[$key])) {
            return self::$cache[$key];
        }

        $agent = new ProxyAgentConfig($proxyUrl, $protocol, $keepAlive);
        self::$cache[$key] = $agent;

        return $agent;
    }

    /**
     * @param  array{keepAlive?:bool}  $options
     * @param  array<string,string>|null  $env
     * @return array{httpAgent?:ProxyAgentConfig,httpsAgent?:ProxyAgentConfig}|null
     */
    public static function getProxyAgents(string $targetUrl, array $options = [], ?array $env = null): ?array
    {
        $agent = self::getProxyAgent($targetUrl, $options, $env);
        if ($agent === null) {
            return null;
        }

        return str_starts_with($targetUrl, 'https:')
            ? ['httpsAgent' => $agent]
            : ['httpAgent' => $agent];
    }

    public static function resetProxyAgents(): void
    {
        foreach (self::$cache as $agent) {
            $agent->destroy();
        }
        self::$cache = [];
    }

    // --- Instance delegates ---

    public function proxyUrl(string $targetUrl): ?string
    {
        return self::getProxyUrl($targetUrl, $this->env);
    }

    public function isProxied(string $targetUrl): bool
    {
        return self::shouldProxy($targetUrl, $this->env);
    }

    /** @param array{keepAlive?:bool} $options */
    public function agent(string $targetUrl, array $options = []): ?ProxyAgentConfig
    {
        return self::getProxyAgent($targetUrl, $options, $this->env);
    }

    /**
     * @param  array{keepAlive?:bool}  $options
     * @return array{httpAgent?:ProxyAgentConfig,httpsAgent?:ProxyAgentConfig}|null
     */
    public function agents(string $targetUrl, array $options = []): ?array
    {
        return self::getProxyAgents($targetUrl, $options, $this->env);
    }

    /**
     * Exact port of `proxy-from-env`'s `getProxyForUrl`.
     *
     * @param  array<string,string>|null  $env
     */
    private static function getProxyForUrl(string $url, ?array $env): string
    {
        $parsed = self::parseTargetUrl($url);
        if ($parsed === null) {
            return '';
        }

        $proto = $parsed['protocol'];
        $hostname = $parsed['hostname'];
        $port = $parsed['port'] > 0 ? $parsed['port'] : (self::DEFAULT_PORTS[$proto] ?? 0);

        if (! self::shouldProxyHost($hostname, $port, $env)) {
            return '';
        }

        $proxy = self::getEnv($proto.'_proxy', $env);
        if ($proxy === '') {
            $proxy = self::getEnv('all_proxy', $env);
        }
        if ($proxy !== '' && ! str_contains($proxy, '://')) {
            $proxy = $proto.'://'.$proxy;
        }

        return $proxy;
    }

    /** @param array<string,string>|null $env */
    private static function shouldProxyHost(string $hostname, int $port, ?array $env): bool
    {
        $noProxy = strtolower(self::getEnv('no_proxy', $env));
        if ($noProxy === '') {
            return true;
        }
        if ($noProxy === '*') {
            return false;
        }

        $entries = preg_split('/[,\s]/', $noProxy) ?: [];
        foreach ($entries as $proxy) {
            if ($proxy === '') {
                continue;
            }
            if (preg_match('/^(.+):(\d+)$/', $proxy, $m) === 1) {
                $parsedProxyHostname = $m[1];
                $parsedProxyPort = (int) $m[2];
            } else {
                $parsedProxyHostname = $proxy;
                $parsedProxyPort = 0;
            }

            if ($parsedProxyPort !== 0 && $parsedProxyPort !== $port) {
                continue;
            }

            if (! str_starts_with($parsedProxyHostname, '.') && ! str_starts_with($parsedProxyHostname, '*')) {
                if ($hostname === $parsedProxyHostname) {
                    return false;
                }

                continue;
            }

            if (str_starts_with($parsedProxyHostname, '*')) {
                $parsedProxyHostname = substr($parsedProxyHostname, 1);
            }
            if (str_ends_with($hostname, $parsedProxyHostname)) {
                return false;
            }
        }

        return true;
    }

    /** @param array<string,string>|null $env */
    private static function getEnv(string $key, ?array $env): string
    {
        $lower = strtolower($key);
        $upper = strtoupper($key);
        if ($env !== null) {
            if (isset($env[$lower]) && $env[$lower] !== '') {
                return $env[$lower];
            }
            if (isset($env[$upper]) && $env[$upper] !== '') {
                return $env[$upper];
            }

            return '';
        }

        $val = getenv($lower);
        if (is_string($val) && $val !== '') {
            return $val;
        }
        $val = getenv($upper);
        if (is_string($val) && $val !== '') {
            return $val;
        }

        return '';
    }

    /** @return array{protocol:string,hostname:string,port:int}|null */
    private static function parseTargetUrl(string $url): ?array
    {
        $trimmed = trim($url);
        if ($trimmed === '' || preg_match('/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/s', $trimmed, $m) !== 1) {
            return null;
        }
        $protocol = strtolower($m[1]);
        $rest = $m[2];
        $slashPos = strcspn($rest, '/?#');
        $authority = substr($rest, 0, $slashPos);
        if ($authority === '') {
            return null;
        }
        $atPos = strrpos($authority, '@');
        $hostPort = $atPos !== false ? substr($authority, $atPos + 1) : $authority;
        if ($hostPort === '') {
            return null;
        }

        $port = 0;
        if (str_starts_with($hostPort, '[')) {
            $close = strpos($hostPort, ']');
            if ($close === false) {
                return null;
            }
            $hostname = strtolower(substr($hostPort, 0, $close + 1));
            $after = substr($hostPort, $close + 1);
            if ($after !== '') {
                if (! str_starts_with($after, ':')) {
                    return null;
                }
                $portStr = substr($after, 1);
                if ($portStr !== '' && (! ctype_digit($portStr) || (int) $portStr > 65535)) {
                    return null;
                }
                $port = $portStr !== '' ? (int) $portStr : 0;
            }
        } else {
            $colonPos = strrpos($hostPort, ':');
            if ($colonPos !== false) {
                $hostname = strtolower(substr($hostPort, 0, $colonPos));
                $portStr = substr($hostPort, $colonPos + 1);
                if ($portStr !== '' && (! ctype_digit($portStr) || (int) $portStr > 65535)) {
                    return null;
                }
                $port = $portStr !== '' ? (int) $portStr : 0;
            } else {
                $hostname = strtolower($hostPort);
            }
        }

        if ($hostname === '') {
            return null;
        }

        return ['protocol' => $protocol, 'hostname' => $hostname, 'port' => $port];
    }
}
