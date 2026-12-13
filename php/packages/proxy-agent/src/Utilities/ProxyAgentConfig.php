<?php

declare(strict_types=1);

namespace Molecule\Utilities;

/**
 * Memoized proxy agent configuration for HTTP/HTTPS SDK clients (e.g. Guzzle / cURL).
 */
final class ProxyAgentConfig
{
    private bool $destroyed = false;

    public function __construct(
        public readonly string $proxyUrl,
        public readonly string $protocol,
        public readonly bool $keepAlive = true,
    ) {}

    /** @return array<string,mixed> */
    public function toGuzzleOptions(): array
    {
        return [
            'proxy' => [$this->protocol => $this->proxyUrl],
            'headers' => [
                'Connection' => $this->keepAlive ? 'keep-alive' : 'close',
            ],
        ];
    }

    /** @return array<int,mixed> */
    public function toCurlOptions(): array
    {
        $opts = [
            CURLOPT_PROXY => $this->proxyUrl,
        ];
        if ($this->protocol === 'https') {
            $opts[CURLOPT_HTTPPROXYTUNNEL] = true;
        }
        if (! $this->keepAlive) {
            $opts[CURLOPT_FORBID_REUSE] = true;
        }

        return $opts;
    }

    public function destroy(): void
    {
        $this->destroyed = true;
    }

    public function isDestroyed(): bool
    {
        return $this->destroyed;
    }
}
