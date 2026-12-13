<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use SensitiveParameter;
use Throwable;

final readonly class IexEquityPrices
{
    public const string RATE_LIMITED = IexEquityPricesException::RATE_LIMITED;

    public const string MISSING_API_KEY = IexEquityPricesException::MISSING_API_KEY;

    public const string UPSTREAM_ERROR = IexEquityPricesException::UPSTREAM_ERROR;

    private const string DEFAULT_BASE_URL = 'https://cloud.iexapis.com/stable';

    private const int DEFAULT_TIMEOUT_MS = 10_000;

    /** @var list<string> */
    private const array SUPPORTED_EXCHANGES = [
        'NYSE',
        'NASDAQ',
        'AMEX',
        'BATS',
        'NYSE ARCA',
        'IEX',
        'OTC',
    ];

    /** @var array<string,string> */
    private const array RANGE_TO_IEX = [
        '1d' => '1d',
        '5d' => '5d',
        '1m' => '1m',
        '3m' => '3m',
        '6m' => '6m',
        '1y' => '1y',
        '5y' => '5y',
        'max' => 'max',
    ];

    private ?string $apiKey;

    private string $baseUrl;

    private int $timeoutMs;

    /**
     * @param  array<string,mixed>  $config
     * @param  (Closure():float)|null  $clock
     */
    public function __construct(
        #[SensitiveParameter] array $config = [],
        private ClientInterface $http = new Client,
        private ?Closure $clock = null,
    ) {
        $this->apiKey = array_key_exists('apiKey', $config) && is_string($config['apiKey'])
            ? $config['apiKey']
            : null;
        $baseUrl = $config['baseUrl'] ?? null;
        if (! is_string($baseUrl) || $baseUrl === '') {
            $envBase = getenv('IEX_BASE_URL');
            $baseUrl = is_string($envBase) && $envBase !== '' ? $envBase : self::DEFAULT_BASE_URL;
        }
        $this->baseUrl = preg_replace('/\/$/u', '', $baseUrl) ?? $baseUrl;
        $timeout = $config['timeout'] ?? null;
        $this->timeoutMs = (is_int($timeout) || is_float($timeout)) ? (int) $timeout : self::DEFAULT_TIMEOUT_MS;
    }

    public static function sanitizeUrl(string $url): string
    {
        return preg_replace('/([?&])token=[^&]*/iu', '$1token=REDACTED', $url) ?? $url;
    }

    /**
     * @return array{symbol:string,price:int|float,currency:string,ts:string,exchange?:string}
     */
    public function getQuote(string $symbol): array
    {
        $apiKey = $this->requireApiKey();
        $url = $this->buildUrl('/stock/'.self::encodeUriComponent($symbol).'/quote', $apiKey);
        [, $body] = $this->fetchJson($url);

        return $this->mapQuote($symbol, is_array($body) ? $body : []);
    }

    /**
     * @return list<array{ts:string,close:int|float}>
     */
    public function getHistorical(string $symbol, string $range): array
    {
        $apiKey = $this->requireApiKey();
        $iexRange = self::RANGE_TO_IEX[$range] ?? throw new IexEquityPricesException(
            "Unsupported IEX Cloud historical range: {$range}",
            self::UPSTREAM_ERROR,
        );
        $url = $this->buildUrl('/stock/'.self::encodeUriComponent($symbol).'/chart/'.$iexRange, $apiKey);
        [$isList, $body] = $this->fetchJson($url);
        if (! $isList || ! is_array($body)) {
            return [];
        }

        return self::mapChart($body);
    }

    /**
     * @return list<array{symbol:string,name:string,exchange?:string,currency?:string}>
     */
    public function searchSymbol(string $query): array
    {
        $apiKey = $this->requireApiKey();
        $url = $this->buildUrl('/search/'.self::encodeUriComponent($query), $apiKey);
        [$isList, $body] = $this->fetchJson($url);
        if (! $isList || ! is_array($body)) {
            return [];
        }

        return self::mapMatches($body);
    }

    /**
     * @return array{symbol:string,marketCap?:int|float,peRatio?:int|float,eps?:int|float,dividendYield?:int|float}
     */
    public function getFundamentals(string $symbol): array
    {
        $apiKey = $this->requireApiKey();
        $encoded = self::encodeUriComponent($symbol);
        $companyUrl = $this->buildUrl("/stock/{$encoded}/company", $apiKey);
        $statsUrl = $this->buildUrl("/stock/{$encoded}/stats", $apiKey);
        [, $company] = $this->fetchJson($companyUrl);
        [, $stats] = $this->fetchJson($statsUrl);

        return self::mapFundamentals(
            $symbol,
            is_array($company) ? $company : [],
            is_array($stats) ? $stats : [],
        );
    }

    /**
     * @return list<string>
     */
    public function listSupportedExchanges(): array
    {
        return self::SUPPORTED_EXCHANGES;
    }

    private function requireApiKey(): string
    {
        $key = $this->apiKey;
        if ($key === null) {
            $envKey = getenv('IEX_API_KEY');
            $key = is_string($envKey) ? $envKey : null;
        }
        if ($key === null || $key === '') {
            throw new IexEquityPricesException(
                'IEX Cloud API key not configured. Set IEX_API_KEY or pass apiKey to createProvider().',
                self::MISSING_API_KEY,
            );
        }

        return $key;
    }

    /** @param array<string,string> $extraParams */
    private function buildUrl(string $path, string $apiKey, array $extraParams = []): string
    {
        $params = ['token' => $apiKey];
        foreach ($extraParams as $key => $value) {
            $params[$key] = $value;
        }

        return $this->baseUrl.$path.'?'.self::buildQuery($params);
    }

    /**
     * @return array{0:bool,1:mixed}
     */
    private function fetchJson(string $url): array
    {
        try {
            $response = $this->http->request('GET', $url, [
                'headers' => ['Accept' => 'application/json'],
                'timeout' => $this->timeoutMs / 1000,
                'http_errors' => false,
            ]);
        } catch (Throwable) {
            throw new IexEquityPricesException(
                'IEX Cloud request to '.self::sanitizeUrl($url).' failed.',
                self::UPSTREAM_ERROR,
            );
        }
        $status = $response->getStatusCode();
        if ($status === 402) {
            throw new IexEquityPricesException(
                'IEX Cloud quota exhausted or payment required for '.self::sanitizeUrl($url).' (status 402)',
                self::RATE_LIMITED,
                402,
            );
        }
        if ($status < 200 || $status >= 300) {
            throw new IexEquityPricesException(
                'IEX Cloud request to '.self::sanitizeUrl($url)." failed with status {$status}",
                self::UPSTREAM_ERROR,
                $status,
            );
        }
        $raw = (string) $response->getBody();
        $probe = json_decode($raw, false);
        if (json_last_error() !== JSON_ERROR_NONE) {
            throw new IexEquityPricesException(
                'IEX Cloud request to '.self::sanitizeUrl($url).' returned invalid JSON.',
                self::UPSTREAM_ERROR,
            );
        }

        return [is_array($probe), json_decode($raw, true)];
    }

    /**
     * @param  array<mixed>  $body
     * @return array{symbol:string,price:int|float,currency:string,ts:string,exchange?:string}
     */
    private function mapQuote(string $symbol, array $body): array
    {
        $latestPrice = $body['latestPrice'] ?? null;
        $price = (is_int($latestPrice) || is_float($latestPrice)) ? $latestPrice : ($body['close'] ?? null);
        if ((! is_int($price) && ! is_float($price)) || ! is_finite((float) $price)) {
            $echoed = is_string($body['symbol'] ?? null) ? $body['symbol'] : $symbol;
            throw new IexEquityPricesException(
                "IEX Cloud returned no price for symbol {$echoed}",
                self::UPSTREAM_ERROR,
            );
        }
        $latestUpdate = $body['latestUpdate'] ?? null;
        if ((is_int($latestUpdate) || is_float($latestUpdate)) && is_finite((float) $latestUpdate)) {
            $ts = self::msToIso($latestUpdate) ?? $this->nowIso();
        } else {
            $ts = $this->nowIso();
        }
        $result = [
            'symbol' => is_string($body['symbol'] ?? null) ? $body['symbol'] : $symbol,
            'price' => self::normalizeNumber($price),
            'currency' => is_string($body['currency'] ?? null) ? $body['currency'] : 'USD',
            'ts' => $ts,
        ];
        $primaryExchange = $body['primaryExchange'] ?? null;
        if (is_string($primaryExchange) && $primaryExchange !== '') {
            $result['exchange'] = $primaryExchange;
        }

        return $result;
    }

    /**
     * @param  array<mixed>  $bars
     * @return list<array{ts:string,close:int|float}>
     */
    private static function mapChart(array $bars): array
    {
        $result = [];
        foreach ($bars as $bar) {
            if (! is_array($bar)) {
                continue;
            }
            $close = $bar['close'] ?? null;
            if ((! is_int($close) && ! is_float($close)) || ! is_finite((float) $close)) {
                continue;
            }
            $date = $bar['date'] ?? null;
            if (! is_string($date) || $date === '') {
                continue;
            }
            $minute = $bar['minute'] ?? null;
            $tsString = (is_string($minute) && $minute !== '')
                ? "{$date}T{$minute}:00Z"
                : "{$date}T00:00:00Z";
            $ts = self::parseIsoTimestamp($tsString);
            if ($ts === null) {
                continue;
            }
            $result[] = ['ts' => $ts, 'close' => self::normalizeNumber($close)];
        }

        return $result;
    }

    /**
     * @param  array<mixed>  $company
     * @param  array<mixed>  $stats
     * @return array{symbol:string,marketCap?:int|float,peRatio?:int|float,eps?:int|float,dividendYield?:int|float}
     */
    private static function mapFundamentals(string $symbol, array $company, array $stats): array
    {
        $result = [
            'symbol' => is_string($company['symbol'] ?? null) ? $company['symbol'] : $symbol,
        ];
        $marketCap = $stats['marketcap'] ?? null;
        if ((is_int($marketCap) || is_float($marketCap)) && is_finite((float) $marketCap)) {
            $result['marketCap'] = self::normalizeNumber($marketCap);
        }
        $peRatio = $stats['peRatio'] ?? null;
        if ((is_int($peRatio) || is_float($peRatio)) && is_finite((float) $peRatio)) {
            $result['peRatio'] = self::normalizeNumber($peRatio);
        }
        $eps = $stats['ttmEPS'] ?? null;
        if ((is_int($eps) || is_float($eps)) && is_finite((float) $eps)) {
            $result['eps'] = self::normalizeNumber($eps);
        }
        $dividendYield = $stats['dividendYield'] ?? null;
        if ((is_int($dividendYield) || is_float($dividendYield)) && is_finite((float) $dividendYield)) {
            $result['dividendYield'] = self::normalizeNumber($dividendYield / 100);
        }

        return $result;
    }

    /**
     * @param  array<mixed>  $rows
     * @return list<array{symbol:string,name:string,exchange?:string,currency?:string}>
     */
    private static function mapMatches(array $rows): array
    {
        $result = [];
        foreach ($rows as $row) {
            if (! is_array($row)) {
                continue;
            }
            $sym = $row['symbol'] ?? null;
            $name = $row['securityName'] ?? null;
            if (! is_string($sym) || $sym === '' || ! is_string($name) || $name === '') {
                continue;
            }
            $match = ['symbol' => $sym, 'name' => $name];
            $exchange = $row['exchange'] ?? null;
            if (is_string($exchange) && $exchange !== '') {
                $match['exchange'] = $exchange;
            }
            $currency = $row['currency'] ?? null;
            if (is_string($currency) && $currency !== '') {
                $match['currency'] = $currency;
            }
            $result[] = $match;
        }

        return $result;
    }

    private static function normalizeNumber(int|float $value): int|float
    {
        if (is_int($value)) {
            return $value;
        }
        if ($value == 0.0) {
            return 0;
        }
        if (abs($value) <= 9_007_199_254_740_991.0 && floor($value) === $value) {
            return (int) $value;
        }

        return $value;
    }

    private static function msToIso(int|float $ms): ?string
    {
        if (! is_finite((float) $ms) || abs((float) $ms) > 8_640_000_000_000_000.0) {
            return null;
        }
        $totalMs = (int) $ms;
        $sec = intdiv($totalMs, 1000);
        $rem = $totalMs % 1000;
        if ($rem < 0) {
            $sec--;
            $rem += 1000;
        }
        $dt = (new DateTimeImmutable('@'.$sec))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').sprintf('.%03dZ', $rem);
    }

    private static function parseIsoTimestamp(string $iso): ?string
    {
        if (preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/', $iso) !== 1) {
            return null;
        }
        try {
            $dt = new DateTimeImmutable($iso, new DateTimeZone('UTC'));

            return $dt->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
        } catch (Throwable) {
            return null;
        }
    }

    private function nowIso(): string
    {
        $nowSec = $this->clock !== null ? ($this->clock)() : microtime(true);

        return self::msToIso((int) floor($nowSec * 1000.0)) ?? '1970-01-01T00:00:00.000Z';
    }

    private static function encodeUriComponent(string $value): string
    {
        return strtr(rawurlencode($value), [
            '%21' => '!',
            '%2A' => '*',
            '%27' => "'",
            '%28' => '(',
            '%29' => ')',
        ]);
    }

    /** @param array<string,string> $params */
    private static function buildQuery(array $params): string
    {
        return str_replace(['~', '%2A'], ['%7E', '*'], http_build_query($params, '', '&', PHP_QUERY_RFC1738));
    }
}
