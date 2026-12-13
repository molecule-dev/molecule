<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\Factory;
use RuntimeException;

final class MoleculeVault implements Secrets
{
    public readonly string $name;

    /** @var array<string,array{value:?string,at:int}> */
    private array $cache = [];

    private ?RuntimeException $denied = null;

    private readonly string $url;

    private readonly string $token;

    private readonly string $appId;

    /** @param array<string,mixed> $config */
    public function __construct(private readonly Factory $http, #[\SensitiveParameter] array $config = [], private readonly int $cacheTtl = 60000, private readonly bool $staleWhileError = true, private readonly ?\Closure $clock = null)
    {
        $this->name = 'molecule';
        $this->url = rtrim($config['vaultUrl'] ?? env('MOLECULE_VAULT_URL', 'https://api.molecule.dev/v1/vault'), '/');
        $this->appId = $config['appId'] ?? env('MOLECULE_APP_ID', '');
        $this->token = $config['token'] ?? env('MOLECULE_VAULT_TOKEN', '');
        $parts = parse_url($this->url);
        if (empty($parts['host']) || array_intersect_key($parts, array_flip(['user', 'pass', 'query', 'fragment'])) || ! (($parts['scheme'] ?? '') === 'https' || (($parts['scheme'] ?? '') === 'http' && in_array($parts['host'], ['127.0.0.1', '[::1]', 'localhost'], true)))) {
            throw new \InvalidArgumentException('Use an HTTPS or loopback vault endpoint.');
        }
    }

    private function request(string $path, string $method = 'GET', #[\SensitiveParameter] ?string $value = null): string
    {
        if ($this->token === '') {
            throw new RuntimeException('Molecule vault token not configured. Set MOLECULE_VAULT_TOKEN or pass token option.');
        }
        $client = $this->http->asJson()->withToken($this->token)->withoutRedirecting()->timeout(10);
        if ($this->appId !== '') {
            $client->withHeaders(['X-Molecule-App-Id' => $this->appId]);
        }
        try {
            $response = $client->send($method, $this->url.'/secrets'.$path, $value === null ? [] : ['json' => compact('value')]);
        } catch (ConnectionException) {
            throw new RuntimeException('Molecule vault network request failed.');
        }
        if (! $response->successful()) {
            $status = $response->status();
            $exception = new RuntimeException("Molecule vault error: $status", $status);
            if ($status === 401 || $status === 403) {
                $this->cache = [];
                $this->denied = $exception;
            }
            throw $exception;
        }
        $this->denied = null;

        return $response->body();
    }

    public function get(string $key): ?string
    {
        return $this->getMany([$key])[$key];
    }

    /** @param list<string> $keys
     * @return array<string,string|null> */
    public function getMany(array $keys): array
    {
        if (! $keys) {
            return [];
        }
        $now = $this->clock ? ($this->clock)() : (int) floor(microtime(true) * 1000);
        $result = [];
        $fresh = true;
        foreach ($keys as $key) {
            if (! isset($this->cache[$key]) || $now - $this->cache[$key]['at'] >= $this->cacheTtl) {
                $fresh = false;
                break;
            }
            $result[$key] = $this->cache[$key]['value'];
        }
        if ($fresh) {
            return $result;
        }
        try {
            $raw = $this->request('?keys='.str_replace(['~', '%2A'], ['%7E', '*'], urlencode(implode(',', $keys))));
            $data = json_decode($raw);
            if (! $data instanceof \stdClass) {
                throw new RuntimeException('Molecule vault returned an invalid secret map.');
            }
            $values = get_object_vars($data);
            foreach ($keys as $key) {
                if (array_key_exists($key, $values) && ! is_string($values[$key])) {
                    throw new RuntimeException('Molecule vault returned an invalid secret value.');
                }
                $result[$key] = $values[$key] ?? null;
            }
            foreach ($result as $key => $value) {
                unset($this->cache[$key]);
                $this->cache[$key] = ['value' => $value, 'at' => $now];
                if (count($this->cache) > 1024) {
                    unset($this->cache[array_key_first($this->cache)]);
                }
            }

            return $result;
        } catch (RuntimeException $e) {
            if ($this->denied) {
                throw $this->denied;
            }
            foreach ($keys as $key) {
                $env = getenv($key);
                $result[$key] = $this->staleWhileError && isset($this->cache[$key]) ? $this->cache[$key]['value'] : ($env === false ? null : $env);
            }

            return $result;
        }
    }

    private function update(string $key, #[\SensitiveParameter] ?string $value): void
    {
        if (in_array($key, ['', '.', '..'], true)) {
            throw new \InvalidArgumentException('Invalid vault secret key.');
        }
        $path = strtr(rawurlencode($key), ['%21' => '!', '%27' => "'", '%28' => '(', '%29' => ')', '%2A' => '*']);
        $this->request('/'.$path, $value === null ? 'DELETE' : 'PUT', $value);
        $this->cache = [];
    }

    public function set(string $key, #[\SensitiveParameter] string $value): void
    {
        $this->update($key, $value);
    }

    public function delete(string $key): void
    {
        $this->update($key, null);
    }

    public function isAvailable(): bool
    {
        try {
            $this->request('');

            return true;
        } catch (RuntimeException) {
            return false;
        }
    }

    /** @param list<string> $keys */
    public function syncToEnv(array $keys): void
    {
        try {
            $values = $this->getMany($keys);
        } catch (RuntimeException) {
            return;
        }
        foreach ($values as $key => $value) {
            if ($value !== null && preg_match('/^[a-zA-Z_][a-zA-Z0-9_]*$/D', $key) && ! str_contains($value, "\0")) {
                putenv("$key=$value");
                $_ENV[$key] = $value;
            }
        }
    }
}
