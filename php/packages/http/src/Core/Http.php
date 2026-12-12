<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;

final readonly class Http
{
    public function __construct(private Bonds $bonds, private HttpClient $fallback = new HttpClient) {}

    public function getClient(): ClientContract
    {
        $client = $this->bonds->get('http-client') ?? $this->fallback;
        if (! $client instanceof ClientContract) {
            throw new \LogicException('Invalid HTTP client');
        }

        return $client;
    }

    public function setClient(ClientContract $client): void
    {
        $this->bonds->bond('http-client', $client);
    }

    public function hasClient(): bool
    {
        return $this->bonds->isBonded('http-client');
    }

    public function request(string $url, mixed ...$args): mixed
    {
        return $this->getClient()->request($url, ...$args);
    }

    public function get(string $url, mixed ...$args): mixed
    {
        return $this->getClient()->get($url, ...$args);
    }

    public function post(string $url, mixed ...$args): mixed
    {
        return $this->getClient()->post($url, ...$args);
    }

    public function put(string $url, mixed ...$args): mixed
    {
        return $this->getClient()->put($url, ...$args);
    }

    public function patch(string $url, mixed ...$args): mixed
    {
        return $this->getClient()->patch($url, ...$args);
    }

    public function del(string $url, mixed ...$args): mixed
    {
        return $this->getClient()->delete($url, ...$args);
    }
}
