<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Illuminate\Http\Client\Factory;

final readonly class CoinMarketCap extends CoinProvider
{
    /** @param (Closure():float)|null $clock */
    public function __construct(Factory $http, #[\SensitiveParameter] ?string $apiKey = null, ?string $baseUrl = null, int $timeout = 10000, private ?Closure $clock = null)
    {
        parent::__construct($http, 'CoinMarketCap', $baseUrl ?: 'https://pro-api.coinmarketcap.com/v1', 'X-CMC_PRO_API_KEY', $apiKey, $timeout);
    }

    /** @return array<mixed> */
    private function listings(int $start, int $limit, string $currency, bool $ascending): array
    {
        return $this->fetch('cryptocurrency/listings/latest', ['start' => $start, 'limit' => $limit, 'convert' => strtoupper($currency), 'sort' => 'market_cap', 'sort_dir' => $ascending ? 'asc' : 'desc'])['data'];
    }

    /** @param array<mixed> $row
     * @return array<mixed> */
    private function quote(array $row, string $currency): array
    {
        return $row['quote'][strtoupper($currency)] ?? $row['quote'][$currency] ?? [];
    }

    /** @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function listCoins(?array $options = null): array
    {
        $vsCurrency = $options['vsCurrency'] ?? 'usd';
        $limit = $options['limit'] ?? 100;
        $rows = $this->listings((($options['page'] ?? 1) - 1) * $limit + 1, $limit, $vsCurrency, ($options['order'] ?? null) === 'market-cap-asc');
        $out = [];
        foreach ($rows as $row) {
            $q = $this->quote($row, $vsCurrency);
            $out[] = ['id' => (string) $row['id'], 'symbol' => $row['symbol'], 'name' => $row['name'], 'vsCurrency' => $vsCurrency, 'price' => $q['price'] ?? 0, 'rank' => self::number($row['cmc_rank'] ?? null), 'change24h' => self::number($q['percent_change_24h'] ?? null), 'asOf' => self::iso($q['last_updated'] ?? $row['last_updated'] ?? null)];
        }

        return $out;
    }

    /** @param array<string,string|null> $range
     * @return array<mixed>|null */
    private function lookup(string $id, string $currency, array $range = []): ?array
    {
        $field = ctype_digit(trim($id)) ? 'id' : 'symbol';
        $target = $range ? 'historical' : 'latest';
        $data = $this->fetch('cryptocurrency/quotes/'.$target, [$field => $id] + array_filter($range) + ['convert' => strtoupper($currency)])['data'];
        $entry = $data[$id] ?? $data[strtoupper($id)] ?? [];

        return array_is_list($entry) ? ($entry[0] ?? null) : $entry;
    }

    /** @return array<string,mixed> */
    private function latest(string $id, string $vsCurrency, bool $stats): array
    {
        $kind = $stats ? 'market' : 'price';
        $row = $this->lookup($id, $vsCurrency) ?? throw new \RuntimeException("CoinMarketCap returned no $kind data for coin '$id'");
        $q = $this->quote($row, $vsCurrency);
        $price = $this->price($q['price'] ?? null, $id, $vsCurrency, $stats);
        $change24h = self::number($q['percent_change_24h'] ?? null);
        $asOf = self::iso($q['last_updated'] ?? $row['last_updated'] ?? null);
        $result = compact('id', 'vsCurrency', 'price');
        if ($stats) {
            $result += ['marketCap' => self::number($q['market_cap'] ?? null), 'volume24h' => self::number($q['volume_24h'] ?? null), 'circulatingSupply' => self::number($row['circulating_supply'] ?? null), 'totalSupply' => self::number($row['total_supply'] ?? null)];
        }

        return $result + compact('change24h', 'asOf');
    }

    /** @return array<string,mixed> */
    public function getPrice(string $id, ?string $vsCurrency = null): array
    {
        return $this->latest($id, $vsCurrency ?? 'usd', false);
    }

    /** @return array<string,mixed> */
    public function getMarketStats(string $id, ?string $vsCurrency = null): array
    {
        return $this->latest($id, $vsCurrency ?? 'usd', true);
    }

    /** @return list<array<string,mixed>> */
    public function getHistorical(string $id, int|string $days, ?string $vsCurrency = null): array
    {
        $vsCurrency ??= 'usd';
        $now = $this->clock ? ($this->clock)() : microtime(true);
        $start = max(-8640000000000, $now - (is_int($days) && $days > 0 ? $days : 1) * 86400);
        $row = $this->lookup($id, $vsCurrency, ['time_start' => self::iso($start), 'time_end' => self::iso($now)]);
        $out = [];
        foreach ($row['quotes'] ?? [] as $sample) {
            $price = self::number($this->quote($sample, $vsCurrency)['price'] ?? null);
            if ($price !== null) {
                $out[] = ['ts' => self::iso($sample['timestamp']), 'price' => $price];
            }
        }

        return $out;
    }

    /** @return list<string> */
    public function listSupportedSymbols(): array
    {
        $ids = [];
        for ($start = 1; ; $start += 5000) {
            $rows = $this->listings($start, 5000, 'USD', false);
            foreach ($rows as $row) {
                $ids[] = (string) $row['id'];
            }
            if (count($rows) < 5000) {
                return $ids;
            }
        }
    }
}
