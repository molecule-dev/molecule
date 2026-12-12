<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\Factory;
use RuntimeException;

final class Doppler implements Secrets
{
    private const BASE = 'https://api.doppler.com/v3/configs/config/secrets';

    /** @var array<string,string> */
    private array $values = [];

    private float $expires = 0;

    private ?RuntimeException $denied = null;

    private readonly ?string $token;

    private readonly bool $fallback;

    public function __construct(private readonly Factory $http, #[\SensitiveParameter] ?string $token = null, ?bool $fallbackToEnv = null, private readonly ?string $project = null, private readonly ?string $config = null, private readonly int $cacheTtl = 60000)
    {
        $this->token = $token ?? env('DOPPLER_TOKEN');
        $this->fallback = $fallbackToEnv ?? ! in_array(strtolower((string) (getenv('DOPPLER_FALLBACK_TO_ENV') ?: 'true')), ['no', 'off', 'false'], true) && getenv('DOPPLER_FALLBACK_TO_ENV') !== '0';
    }

    /** @param array<string,string>|null $changes */
    private function request(#[\SensitiveParameter] ?array $changes = null): void
    {
        if (! $this->token) {
            throw new RuntimeException('Doppler token not configured. Set DOPPLER_TOKEN or pass token option.');
        }
        $client = $this->http->withToken($this->token)->asJson()->withoutRedirecting()->timeout(10);
        $scope = array_filter(['project' => $this->project, 'config' => $this->config], static fn ($value) => $value !== null);
        try {
            $response = $changes === null ? $client->get(self::BASE.'/download', ['format' => 'json'] + $scope) : $client->post(self::BASE, $scope + ['secrets' => $changes]);
        } catch (ConnectionException) {
            throw $this->denied ?? new RuntimeException('Doppler network request failed.');
        }
        if (! $response->successful()) {
            $error = new RuntimeException('Doppler API error: '.$response->status());
            if (in_array($response->status(), [401, 403], true)) {
                $this->denied = $error;
                $this->values = [];
                $this->expires = 0;
            }
            throw $this->denied ?? $error;
        }
        $this->denied = null;
        if ($changes !== null) {
            $this->values = [];
            $this->expires = 0;

            return;
        }
        $values = $response->object();
        if (! is_object($values) || array_filter((array) $values, 'is_string') !== (array) $values) {
            throw new RuntimeException('Doppler returned an invalid secret map.');
        }
        $this->values = (array) $values;
        $this->expires = microtime(true) + $this->cacheTtl / 1000;
    }

    public function get(string $key): ?string
    {
        return $this->getMany([$key])[$key];
    }

    /** @param list<string> $keys
     * @return array<string,string|null> */
    public function getMany(array $keys): array
    {
        try {
            if ($this->expires <= microtime(true)) {
                $this->request();
            }

            return array_replace(array_fill_keys($keys, null), array_intersect_key($this->values, array_flip($keys)));
        } catch (RuntimeException $e) {
            if ($this->denied || ! $this->fallback) {
                throw $e;
            }
            error_log('Doppler request failed. Falling back to environment values.');
            $result = [];
            foreach ($keys as $key) {
                $value = getenv($key);
                $result[$key] = $value === false ? null : $value;
            }

            return $result;
        }
    }

    public function set(string $key, #[\SensitiveParameter] string $value): void
    {
        $this->request([$key => $value]);
    }

    public function delete(string $key): void
    {
        $this->set($key, '');
    }

    public function isAvailable(): bool
    {
        try {
            $this->request();

            return true;
        } catch (RuntimeException) {
            return false;
        }
    }

    /** @param list<string> $keys */
    public function syncToEnv(array $keys): void
    {
        try {
            if ($this->expires <= microtime(true)) {
                $this->request();
            }
            foreach ($keys as $key) {
                if (isset($this->values[$key]) && preg_match('/^[a-zA-Z_][a-zA-Z0-9_]*$/D', $key)) {
                    $value = $this->values[$key];
                    putenv("$key=$value");
                    $_SERVER[$key] = $_ENV[$key] = $value;
                }
            }
        } catch (RuntimeException) {
            error_log('Failed to sync secrets from Doppler.');
        }
    }
}
