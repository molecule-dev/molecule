<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use RuntimeException;

final class Supabase
{
    private ?ClientInterface $anon = null;

    private ?ClientInterface $service = null;

    /** @param array<string,string|null> $settings */
    public function __construct(#[\SensitiveParameter] private array $settings = [], private readonly ?\Closure $handler = null, private readonly ?\Closure $environment = null) {}

    /** @param array<string,string|null> $settings */
    public function configureSupabase(#[\SensitiveParameter] array $settings): void
    {
        $this->settings = array_replace($this->settings, $settings);
        $this->anon = $this->service = null;
    }

    public function resetSupabase(): void
    {
        $this->settings = [];
        $this->anon = $this->service = null;
    }

    private function option(string $name): ?string
    {
        if ($this->environment) {
            return ($this->environment)($name);
        }
        $value = getenv($name);

        return $value === false ? null : $value;
    }

    private function role(): ?string
    {
        return $this->settings['serviceRoleKey'] ?? $this->option('SUPABASE_SERVICE_ROLE_KEY');
    }

    public function hasServiceRole(): bool
    {
        return (bool) $this->role();
    }

    private function client(bool $service): ClientInterface
    {
        $url = $this->settings['url'] ?? $this->option('SUPABASE_URL') ?? $this->option('VITE_SUPABASE_URL');
        $key = $service ? $this->role() : ($this->settings['anonKey'] ?? $this->option('SUPABASE_ANON_KEY') ?? $this->option('VITE_SUPABASE_ANON_KEY') ?? $this->option('VITE_SUPABASE_PUBLISHABLE_KEY'));
        if ($service && ! $key) {
            throw new RuntimeException('SUPABASE_SERVICE_ROLE_KEY is not connected. Ask the user to add it in the Environment panel — never assume it exists.');
        }
        $missing = [];
        if (! $url) {
            $missing[] = 'SUPABASE_URL (or VITE_SUPABASE_URL)';
        }
        if (! $key) {
            $missing[] = 'SUPABASE_ANON_KEY (or VITE_SUPABASE_ANON_KEY / VITE_SUPABASE_PUBLISHABLE_KEY)';
        }
        if (! $url || ! $key) {
            throw new RuntimeException('@molecule/api-supabase is not configured: missing '.implode(' and ', $missing).'. Set the '.($service ? 'env var in the Environment panel or call configureSupabase({ url }).' : 'env var(s) in the Environment panel or call configureSupabase({ url, anonKey }).'));
        }
        $parts = parse_url($url);
        if (! $parts || empty($parts['host']) || ! in_array($parts['scheme'] ?? '', ['http', 'https'], true) || array_intersect_key($parts, array_flip(['query', 'fragment', 'user', 'pass']))) {
            throw new RuntimeException('Invalid Supabase URL.');
        }
        $options = ['base_uri' => rtrim($url, '/').'/', 'headers' => ['apikey' => $key, 'Authorization' => 'Bearer '.$key], 'timeout' => 30, 'allow_redirects' => false, 'http_errors' => false];
        if ($this->handler) {
            $options['handler'] = $this->handler;
        }

        return new Client($options);
    }

    public function getAnonClient(): ClientInterface
    {
        return $this->anon ??= $this->client(false);
    }

    public function getServiceClient(): ClientInterface
    {
        return $this->service ??= $this->client(true);
    }

    /** @return array{userId:string,email?:string}|null */
    public function verifyUserToken(#[\SensitiveParameter] string $token): ?array
    {
        if ($token === '' || preg_match('/[\x00-\x1f\x7f]/', $token)) {
            return null;
        }
        $client = $this->getAnonClient();
        try {
            $response = $client->request('GET', 'auth/v1/user', ['headers' => ['Authorization' => 'Bearer '.$token]]);
            if ($response->getStatusCode() !== 200) {
                return null;
            }
            $data = json_decode((string) $response->getBody(), true, flags: JSON_THROW_ON_ERROR);
            if (! is_string($data['id'] ?? null) || $data['id'] === '') {
                return null;
            }
            $result = ['userId' => $data['id']];
            if (is_string($data['email'] ?? null)) {
                $result['email'] = $data['email'];
            }

            return $result;
        } catch (GuzzleException|\JsonException|RuntimeException) {
            return null;
        }
    }
}
