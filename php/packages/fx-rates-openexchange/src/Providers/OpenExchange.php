<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;
use Molecule\Bonds;
use RuntimeException;

final class OpenExchange extends RateProvider
{
    /** @var list<string> */
    private array $codes = [];

    private float $expires = 0;

    public function __construct(private readonly Factory $http, ?Bonds $bonds = null, private readonly string $baseUrl = 'https://openexchangerates.org/api', #[\SensitiveParameter] private readonly ?string $appId = null, private readonly string $base = 'USD', private readonly int $timeout = 10000, int $cacheTtlMs = 3600000)
    {
        parent::__construct('OpenExchange', $base, $cacheTtlMs, $bonds);
    }

    /** @param array<string,string> $params
     * @return array<string,mixed> */
    private function fetch(string $path, array $params = []): array
    {
        $key = $this->appId ?? env('OPENEXCHANGE_APP_ID');
        if (! $key) {
            throw new RuntimeException('OpenExchangeRates provider is missing app_id (set OPENEXCHANGE_APP_ID or pass config.appId)');
        }
        $target = $this->baseUrl.'/'.$path;
        $safe = $target.($params ? '?'.http_build_query($params) : '');
        try {
            $response = $this->http->withoutRedirecting()->timeout($this->timeout / 1000)->acceptJson()->get($target, $params + ['app_id' => $key]);
        } catch (\Throwable) {
            throw new RuntimeException("OpenExchange request to $safe failed");
        }
        if (! $response->successful()) {
            throw new RuntimeException("OpenExchange request to $safe failed with status ".$response->status());
        }

        return json_decode($response->body(), true, flags: JSON_THROW_ON_ERROR);
    }

    protected function load(?string $date): array
    {
        $key = $date ?? 'latest';
        if ($snapshot = $this->cached($key)) {
            return $snapshot;
        }
        $data = $this->fetch($date === null ? 'latest.json' : "historical/$key.json", ['base' => $this->base]);
        $base = $data['base'];
        $rates = $data['rates'];
        $rates[$base] = 1;
        $asOf = gmdate('Y-m-d\TH:i:s.000\Z', (int) $data['timestamp']);
        $snapshot = compact('asOf', 'base', 'rates');
        $this->remember($key, $snapshot);
        if ($date === null) {
            $this->remember(substr($asOf, 0, 10), $snapshot);
        }

        return $snapshot;
    }

    public function listSupportedCurrencies(): array
    {
        if ($this->expires > microtime(true)) {
            return $this->codes;
        }
        $this->codes = array_keys($this->fetch('currencies.json'));
        sort($this->codes, SORT_STRING);
        $this->expires = microtime(true) + $this->cacheTtlMs / 1000;

        return $this->codes;
    }
}
