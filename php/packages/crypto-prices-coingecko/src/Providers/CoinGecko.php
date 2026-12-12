<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;

final readonly class CoinGecko extends CoinProvider
{
    public function __construct(Factory $http, #[\SensitiveParameter] ?string $apiKey = null, ?string $baseUrl = null, int $timeout = 10000)
    {
        parent::__construct($http, 'CoinGecko', $baseUrl ?: ($apiKey ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3'), 'x-cg-pro-api-key', $apiKey, $timeout);
    }

    /** @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function listCoins(?array $options = null): array
    {
        $vsCurrency = $options['vsCurrency'] ?? 'usd';
        $rows = $this->fetch('coins/markets', ['vs_currency' => $vsCurrency, 'order' => ($options['order'] ?? null) === 'market-cap-asc' ? 'market_cap_asc' : 'market_cap_desc', 'per_page' => $options['limit'] ?? 100, 'page' => $options['page'] ?? 1, 'sparkline' => 'false', 'price_change_percentage' => '24h']);
        $out = [];
        foreach ($rows as $row) {
            $out[] = ['id' => $row['id'], 'symbol' => $row['symbol'], 'name' => $row['name'], 'vsCurrency' => $vsCurrency, 'price' => $row['current_price'], 'rank' => $row['market_cap_rank'], 'change24h' => $row['price_change_percentage_24h'], 'asOf' => self::iso($row['last_updated'])];
        }

        return $out;
    }

    /** @return array<string,mixed> */
    public function getPrice(string $id, ?string $vsCurrency = null): array
    {
        $vsCurrency ??= 'usd';
        $row = $this->fetch('simple/price', ['ids' => $id, 'vs_currencies' => $vsCurrency, 'include_24hr_change' => 'true', 'include_last_updated_at' => 'true'])[$id] ?? throw new \RuntimeException("CoinGecko returned no price data for coin '$id'");
        $price = $this->price($row[$vsCurrency] ?? null, $id, $vsCurrency);
        $change24h = self::number($row[$vsCurrency.'_24h_change'] ?? null);
        $asOf = self::iso(self::number($row['last_updated_at'] ?? null));

        return compact('id', 'vsCurrency', 'price', 'change24h', 'asOf');
    }

    /** @return list<array<string,mixed>> */
    public function getHistorical(string $id, int|string $days, ?string $vsCurrency = null): array
    {
        $data = $this->fetch('coins/'.rawurlencode($id).'/market_chart', ['vs_currency' => $vsCurrency ?? 'usd', 'days' => $days]);
        $rows = [];
        foreach ($data['prices'] as [$ms,$price]) {
            $rows[] = ['ts' => self::iso($ms / 1000), 'price' => $price];
        }

        return $rows;
    }

    /** @return list<string> */
    public function listSupportedSymbols(): array
    {
        return array_column($this->fetch('coins/list'), 'id');
    }

    /** @return array<string,mixed> */
    public function getMarketStats(string $id, ?string $vsCurrency = null): array
    {
        $vsCurrency ??= 'usd';
        $data = $this->fetch('coins/'.rawurlencode($id), ['localization' => 'false', 'tickers' => 'false', 'market_data' => 'true', 'community_data' => 'false', 'developer_data' => 'false', 'sparkline' => 'false']);
        $md = $data['market_data'] ?? [];

        return compact('id', 'vsCurrency') + ['price' => $this->price($md['current_price'][$vsCurrency] ?? null, $id, $vsCurrency, true), 'marketCap' => self::number($md['market_cap'][$vsCurrency] ?? null), 'volume24h' => self::number($md['total_volume'][$vsCurrency] ?? null), 'circulatingSupply' => self::number($md['circulating_supply'] ?? null), 'totalSupply' => self::number($md['total_supply'] ?? null), 'change24h' => self::number($md['price_change_percentage_24h'] ?? null), 'asOf' => self::iso($md['last_updated'] ?? $data['last_updated'] ?? null)];
    }
}
