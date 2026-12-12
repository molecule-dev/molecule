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

final readonly class PolygonEquityPrices
{
    public const string RATE_LIMITED = PolygonEquityPricesException::RATE_LIMITED;

    public const string MISSING_API_KEY = PolygonEquityPricesException::MISSING_API_KEY;

    public const string UPSTREAM_ERROR = PolygonEquityPricesException::UPSTREAM_ERROR;

    private const string DEFAULT_BASE_URL = 'https://api.polygon.io';

    private const int DEFAULT_TIMEOUT_MS = 10_000;

    /** @var array<string,int> */
    private const array MAX_BARS_PER_RANGE = [
        '1d' => 80,
        '5d' => 80,
        '1m' => 22,
        '3m' => 66,
        '6m' => 132,
        '1y' => 264,
        '5y' => 264,
        'max' => PHP_INT_MAX,
    ];

    /** @var array<string,array{multiplier:int,timespan:string,daysBack:int}> */
    private const array RANGE_CONFIG = [
        '1d' => ['multiplier' => 5, 'timespan' => 'minute', 'daysBack' => 1],
        '5d' => ['multiplier' => 30, 'timespan' => 'minute', 'daysBack' => 5],
        '1m' => ['multiplier' => 1, 'timespan' => 'day', 'daysBack' => 31],
        '3m' => ['multiplier' => 1, 'timespan' => 'day', 'daysBack' => 92],
        '6m' => ['multiplier' => 1, 'timespan' => 'day', 'daysBack' => 183],
        '1y' => ['multiplier' => 1, 'timespan' => 'day', 'daysBack' => 366],
        '5y' => ['multiplier' => 1, 'timespan' => 'week', 'daysBack' => 5 * 365],
        'max' => ['multiplier' => 1, 'timespan' => 'month', 'daysBack' => 50 * 365],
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
            $envBase = getenv('POLYGON_BASE_URL');
            $baseUrl = is_string($envBase) && $envBase !== '' ? $envBase : self::DEFAULT_BASE_URL;
        }
        $this->baseUrl = rtrim($baseUrl, '/');
        $timeout = $config['timeout'] ?? null;
        $this->timeoutMs = (is_int($timeout) || is_float($timeout)) ? (int) $timeout : self::DEFAULT_TIMEOUT_MS;
    }

    public static function sanitizeUrl(string $url): string
    {
        return preg_replace('/([?&])apiKey=[^&]*/iu', '$1apiKey=REDACTED', $url) ?? $url;
    }

    /**
     * @return array{symbol:string,price:int|float,currency:string,ts:string}
     */
    public function getQuote(string $symbol): array
    {
        $apiKey = $this->requireApiKey();
        $params = self::buildParams($apiKey);
        $body = $this->fetchJson('/v2/last/trade/'.self::encodeUriComponent($symbol), $params);

        return $this->mapQuote($symbol, $body);
    }

    /**
     * @return list<array{ts:string,close:int|float}>
     */
    public function getHistorical(string $symbol, string $range): array
    {
        $apiKey = $this->requireApiKey();
        $cfg = self::RANGE_CONFIG[$range] ?? throw new PolygonEquityPricesException(
            "Unsupported Polygon.io historical range: {$range}",
            self::UPSTREAM_ERROR,
        );
        $toMs = $this->nowMs();
        $fromMs = $toMs - $cfg['daysBack'] * 24 * 60 * 60 * 1000;
        $params = self::buildParams($apiKey, [
            ['adjusted', 'true'],
            ['sort', 'asc'],
            ['limit', '5000'],
        ]);
        $path = '/v2/aggs/ticker/'.self::encodeUriComponent($symbol)
            .'/range/'.$cfg['multiplier'].'/'.$cfg['timespan']
            .'/'.self::toIsoDate($fromMs).'/'.self::toIsoDate($toMs);
        $body = $this->fetchJson($path, $params);

        return self::mapAggregates($body['results'] ?? null, self::MAX_BARS_PER_RANGE[$range]);
    }

    /**
     * @return list<array{symbol:string,name:string,exchange?:string,currency?:string}>
     */
    public function searchSymbol(string $query): array
    {
        $apiKey = $this->requireApiKey();
        $params = self::buildParams($apiKey, [
            ['search', $query],
            ['active', 'true'],
            ['market', 'stocks'],
            ['limit', '10'],
        ]);
        $body = $this->fetchJson('/v3/reference/tickers', $params);

        return self::mapMatches($body);
    }

    /**
     * @return array{symbol:string,marketCap?:int|float,peRatio?:int|float,eps?:int|float,currency?:string}
     */
    public function getFundamentals(string $symbol): array
    {
        $apiKey = $this->requireApiKey();
        $detailsParams = self::buildParams($apiKey);
        $details = $this->fetchJson('/v3/reference/tickers/'.self::encodeUriComponent($symbol), $detailsParams);
        $financialsParams = self::buildParams($apiKey, [
            ['ticker', $symbol],
            ['limit', '1'],
        ]);
        $financials = $this->fetchJson('/vX/reference/financials', $financialsParams);
        $latestPrice = null;
        try {
            $quote = $this->getQuote($symbol);
            $latestPrice = $quote['price'];
        } catch (Throwable) {
            // Quote failures are non-fatal for fundamentals; peRatio is simply omitted.
        }

        return self::mapFundamentals($symbol, $details, $financials, $latestPrice);
    }

    /**
     * @return list<string>
     */
    public function listSupportedExchanges(): array
    {
        $apiKey = $this->requireApiKey();
        $params = self::buildParams($apiKey, [['asset_class', 'stocks']]);
        $body = $this->fetchJson('/v3/reference/exchanges', $params);

        return self::mapExchanges($body);
    }

    private function requireApiKey(): string
    {
        $key = $this->apiKey;
        if ($key === null) {
            $envKey = getenv('POLYGON_API_KEY');
            $key = is_string($envKey) ? $envKey : null;
        }
        if ($key === null || $key === '') {
            throw new PolygonEquityPricesException(
                'Polygon.io API key not configured. Set POLYGON_API_KEY or pass apiKey to createProvider().',
                self::MISSING_API_KEY,
            );
        }

        return $key;
    }

    private function parseRetryAfter(?string $header): ?int
    {
        if ($header === null) {
            return null;
        }
        $trimmed = trim($header);
        if ($trimmed === '') {
            return null;
        }
        if (is_numeric($trimmed)) {
            $seconds = (float) $trimmed;
            if (is_finite($seconds) && $seconds >= 0.0) {
                return (int) ceil($seconds);
            }

            return null;
        }
        $timestamp = strtotime($trimmed);
        if ($timestamp !== false) {
            $delta = (int) ceil((($timestamp * 1000) - $this->nowMs()) / 1000.0);

            return $delta > 0 ? $delta : 0;
        }

        return null;
    }

    /**
     * @param  array<string,string>  $params
     * @return array<string,mixed>
     */
    private function fetchJson(string $path, array $params): array
    {
        $url = $this->baseUrl.$path.'?'.self::buildQuery($params);
        try {
            $response = $this->http->request('GET', $url, [
                'headers' => ['Accept' => 'application/json'],
                'allow_redirects' => false,
                'timeout' => $this->timeoutMs / 1000,
                'http_errors' => false,
            ]);
        } catch (Throwable) {
            throw new PolygonEquityPricesException(
                'Polygon request failed.',
                self::UPSTREAM_ERROR,
            );
        }
        $status = $response->getStatusCode();
        if ($status === 429) {
            $retryHeader = $response->hasHeader('Retry-After') ? $response->getHeaderLine('Retry-After') : null;
            $retryAfter = $this->parseRetryAfter($retryHeader);
            throw new PolygonEquityPricesException(
                'Polygon.io rate limit reached. Try again shortly.',
                self::RATE_LIMITED,
                $retryAfter,
                429,
            );
        }
        if ($status < 200 || $status >= 300) {
            throw new PolygonEquityPricesException(
                "Polygon.io request failed with status {$status}",
                self::UPSTREAM_ERROR,
                null,
                $status,
            );
        }
        $raw = (string) $response->getBody();
        $probe = json_decode($raw, false);
        if (json_last_error() !== JSON_ERROR_NONE || ! is_object($probe)) {
            throw new PolygonEquityPricesException(
                'Polygon returned an invalid response.',
                self::UPSTREAM_ERROR,
            );
        }
        $decoded = json_decode($raw, true);
        if (! is_array($decoded)) {
            throw new PolygonEquityPricesException(
                'Polygon returned an invalid response.',
                self::UPSTREAM_ERROR,
            );
        }
        $bodyStatus = $decoded['status'] ?? null;
        if (is_string($bodyStatus) && $bodyStatus !== 'OK' && $bodyStatus !== 'DELAYED') {
            throw new PolygonEquityPricesException(
                'Polygon rejected the request.',
                self::UPSTREAM_ERROR,
            );
        }

        return $decoded;
    }

    /**
     * @param  list<array{0:string,1:string}>  $extras
     * @return array<string,string>
     */
    private static function buildParams(string $apiKey, array $extras = []): array
    {
        $params = [];
        foreach ($extras as [$key, $value]) {
            $params[$key] = $value;
        }
        $params['apiKey'] = $apiKey;

        return $params;
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{symbol:string,price:int|float,currency:string,ts:string}
     */
    private function mapQuote(string $symbol, array $body): array
    {
        $result = $body['results'] ?? null;
        $price = is_array($result) ? ($result['p'] ?? null) : null;
        if ((! is_int($price) && ! is_float($price)) || ! is_finite((float) $price)) {
            throw new PolygonEquityPricesException(
                "Polygon.io returned no quote for symbol {$symbol}",
                self::UPSTREAM_ERROR,
            );
        }
        $rawT = $result['t'] ?? null;
        if ((is_int($rawT) || is_float($rawT)) && is_finite((float) $rawT)) {
            $ts = self::msToIso(floor((float) $rawT / 1_000_000.0));
        } else {
            $ts = self::msToIso($this->nowMs());
        }
        if ($ts === null) {
            throw new PolygonEquityPricesException(
                'Polygon returned an invalid quote timestamp.',
                self::UPSTREAM_ERROR,
            );
        }
        $resolvedSymbol = is_string($body['ticker'] ?? null) && $body['ticker'] !== ''
            ? $body['ticker']
            : $symbol;

        return [
            'symbol' => $resolvedSymbol,
            'price' => self::normalizeNumber($price),
            'currency' => 'USD',
            'ts' => $ts,
        ];
    }

    /**
     * @return list<array{ts:string,close:int|float}>
     */
    private static function mapAggregates(mixed $results, int $maxBars): array
    {
        if (! is_array($results) || ! array_is_list($results) || $results === []) {
            return [];
        }
        $sliced = count($results) > $maxBars ? array_slice($results, count($results) - $maxBars) : $results;
        $bars = [];
        foreach ($sliced as $bar) {
            if (! is_array($bar)) {
                continue;
            }
            $close = $bar['c'] ?? null;
            $rawT = $bar['t'] ?? null;
            if (
                (! is_int($close) && ! is_float($close)) || ! is_finite((float) $close)
                || (! is_int($rawT) && ! is_float($rawT)) || ! is_finite((float) $rawT)
            ) {
                continue;
            }
            $ts = self::msToIso($rawT);
            if ($ts !== null) {
                $bars[] = [
                    'ts' => $ts,
                    'close' => self::normalizeNumber($close),
                    'ms' => (int) $rawT,
                ];
            }
        }
        usort($bars, static fn (array $a, array $b): int => $a['ms'] <=> $b['ms']);

        return array_map(
            static fn (array $bar): array => ['ts' => $bar['ts'], 'close' => $bar['close']],
            $bars,
        );
    }

    /**
     * @param  array<string,mixed>  $body
     * @return list<array{symbol:string,name:string,exchange?:string,currency?:string}>
     */
    private static function mapMatches(array $body): array
    {
        $rows = $body['results'] ?? null;
        if (! is_array($rows) || ! array_is_list($rows) || $rows === []) {
            return [];
        }
        $matches = [];
        foreach ($rows as $row) {
            if (! is_array($row)) {
                continue;
            }
            $ticker = $row['ticker'] ?? null;
            $name = $row['name'] ?? null;
            if (! is_string($ticker) || $ticker === '' || ! is_string($name) || $name === '') {
                continue;
            }
            $match = ['symbol' => $ticker, 'name' => $name];
            $exchange = $row['primary_exchange'] ?? null;
            if (is_string($exchange) && $exchange !== '') {
                $match['exchange'] = $exchange;
            }
            $currency = $row['currency_name'] ?? null;
            if (is_string($currency) && $currency !== '') {
                $match['currency'] = strtoupper($currency);
            }
            $matches[] = $match;
        }

        return $matches;
    }

    /**
     * @param  array<string,mixed>  $details
     * @param  array<string,mixed>  $financials
     * @return array{symbol:string,marketCap?:int|float,peRatio?:int|float,eps?:int|float,currency?:string}
     */
    private static function mapFundamentals(
        string $symbol,
        array $details,
        array $financials,
        int|float|null $latestPrice,
    ): array {
        $det = is_array($details['results'] ?? null) ? $details['results'] : null;
        $resolvedSymbol = ($det !== null && is_string($det['ticker'] ?? null) && $det['ticker'] !== '')
            ? $det['ticker']
            : $symbol;
        $result = ['symbol' => $resolvedSymbol];
        if ($det !== null) {
            $marketCap = $det['market_cap'] ?? null;
            if ((is_int($marketCap) || is_float($marketCap)) && is_finite((float) $marketCap)) {
                $result['marketCap'] = self::normalizeNumber($marketCap);
            }
            $currencyName = $det['currency_name'] ?? null;
            if (is_string($currencyName) && $currencyName !== '') {
                $result['currency'] = strtoupper($currencyName);
            }
        }
        $recent = null;
        if (
            isset($financials['results']) && is_array($financials['results'])
            && isset($financials['results'][0]) && is_array($financials['results'][0])
            && isset($financials['results'][0]['financials']) && is_array($financials['results'][0]['financials'])
            && isset($financials['results'][0]['financials']['income_statement']) && is_array($financials['results'][0]['financials']['income_statement'])
        ) {
            $recent = $financials['results'][0]['financials']['income_statement'];
        }
        $diluted = is_array($recent['diluted_earnings_per_share'] ?? null)
            ? ($recent['diluted_earnings_per_share']['value'] ?? null)
            : null;
        $basic = is_array($recent['basic_earnings_per_share'] ?? null)
            ? ($recent['basic_earnings_per_share']['value'] ?? null)
            : null;
        $eps = $diluted ?? $basic;
        if ((is_int($eps) || is_float($eps)) && is_finite((float) $eps)) {
            $result['eps'] = self::normalizeNumber($eps);
            if ($latestPrice !== null && is_finite((float) $latestPrice) && (float) $eps !== 0.0) {
                $result['peRatio'] = self::normalizeNumber($latestPrice / $eps);
            }
        }

        return $result;
    }

    /**
     * @param  array<string,mixed>  $body
     * @return list<string>
     */
    private static function mapExchanges(array $body): array
    {
        $rows = $body['results'] ?? null;
        if (! is_array($rows) || $rows === []) {
            return [];
        }
        $seen = [];
        foreach ($rows as $row) {
            if (! is_array($row)) {
                continue;
            }
            $type = $row['type'] ?? null;
            if (is_string($type) && $type !== '' && $type !== 'exchange') {
                continue;
            }
            $code = $row['acronym'] ?? $row['mic'] ?? $row['operating_mic'] ?? null;
            if (is_string($code) && $code !== '') {
                $seen[$code] = true;
            }
        }
        $codes = array_keys($seen);
        sort($codes, SORT_STRING);

        return $codes;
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

    private static function toIsoDate(int $ms): string
    {
        $sec = intdiv($ms, 1000);
        if (($ms % 1000) < 0) {
            $sec--;
        }
        $dt = (new DateTimeImmutable('@'.$sec))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d');
    }

    private function nowMs(): int
    {
        $nowSec = $this->clock !== null ? ($this->clock)() : microtime(true);

        return (int) floor($nowSec * 1000.0);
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
