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

    private int $expires = 0;

    private bool $denied = false;

    public function __construct(private readonly Factory $http, private readonly ?string $token = null, private readonly ?bool $fallbackToEnv = null) {}

    /** @param array<string,string>|null $changes */
    private function request(?array $changes = null): void
    {
        $token = $this->token ?? env('DOPPLER_TOKEN');
        if (! $token) {
            throw new RuntimeException('Doppler token not configured. Set DOPPLER_TOKEN or pass token option.');
        }
        $client = $this->http->withToken($token)->withoutRedirecting()->timeout(10);
        $response = $changes === null ? $client->get(self::BASE.'/download', ['format' => 'json']) : $client->post(self::BASE, ['secrets' => $changes]);
        if (! $response->successful()) {
            if (in_array($response->status(), [401, 403], true)) {
                $this->denied = true;
                $this->values = [];
                $this->expires = 0;
            }
            throw new RuntimeException('Doppler API error: '.$response->status());
        }
        $this->denied = false;
        $this->expires = 0;
        if ($changes !== null) {
            return;
        }
        $values = $response->object();
        if (! is_object($values) || array_filter((array) $values, 'is_string') !== (array) $values) {
            throw new RuntimeException('Doppler returned an invalid secret map.');
        }
        $this->values = (array) $values;
        $this->expires = time() + 60;
    }

    public function get(string $key): ?string
    {
        return $this->getMany([$key])[$key];
    }

    /** @param list<string> $keys
     * @return array<string,string|null>
     */
    public function getMany(array $keys): array
    {
        try {
            if ($this->expires <= time()) {
                $this->request();
            }

            return array_replace(array_fill_keys($keys, null), array_intersect_key($this->values, array_flip($keys)));
        } catch (RuntimeException|ConnectionException $error) {
            $allowed = $this->fallbackToEnv ?? filter_var(env('DOPPLER_FALLBACK_TO_ENV', true), FILTER_VALIDATE_BOOLEAN);
            if ($this->denied || ! $allowed) {
                throw $error;
            }
            error_log('Doppler request failed. Falling back to environment values.');

            return (new Environment)->getMany($keys);
        }
    }

    public function set(string $key, string $value): void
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
        } catch (RuntimeException|ConnectionException) {
            return false;
        }
    }
}
