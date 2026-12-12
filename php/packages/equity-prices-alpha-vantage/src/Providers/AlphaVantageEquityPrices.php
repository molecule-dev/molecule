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

final readonly class AlphaVantageEquityPrices
{
    public const string RATE_LIMITED = AlphaVantageEquityPricesException::RATE_LIMITED;

    public const string MISSING_API_KEY = AlphaVantageEquityPricesException::MISSING_API_KEY;

    public const string UPSTREAM_ERROR = AlphaVantageEquityPricesException::UPSTREAM_ERROR;

    private const string DEFAULT_BASE_URL = 'https://www.alphavantage.co';

    private const int DEFAULT_TIMEOUT_MS = 10_000;

    /** @var list<string> */
    private const array SUPPORTED_EXCHANGES = [
        'NYSE',
        'NASDAQ',
        'AMEX',
        'BATS',
        'NYSE ARCA',
        'NYSE MKT',
        'OTC',
    ];

    /** @var array<string,array{fn:string,interval:?string,maxBars:int,outputSize:string}> */
    private const array RANGE_CONFIG = [
        '1d' => ['fn' => 'TIME_SERIES_INTRADAY', 'interval' => '60min', 'maxBars' => 8, 'outputSize' => 'compact'],
        '5d' => ['fn' => 'TIME_SERIES_INTRADAY', 'interval' => '60min', 'maxBars' => 40, 'outputSize' => 'compact'],
        '1m' => ['fn' => 'TIME_SERIES_DAILY', 'interval' => null, 'maxBars' => 22, 'outputSize' => 'compact'],
        '3m' => ['fn' => 'TIME_SERIES_DAILY', 'interval' => null, 'maxBars' => 66, 'outputSize' => 'compact'],
        '6m' => ['fn' => 'TIME_SERIES_DAILY', 'interval' => null, 'maxBars' => 132, 'outputSize' => 'compact'],
        '1y' => ['fn' => 'TIME_SERIES_DAILY', 'interval' => null, 'maxBars' => 264, 'outputSize' => 'full'],
        '5y' => ['fn' => 'TIME_SERIES_DAILY', 'interval' => null, 'maxBars' => 1320, 'outputSize' => 'full'],
        'max' => ['fn' => 'TIME_SERIES_DAILY', 'interval' => null, 'maxBars' => PHP_INT_MAX, 'outputSize' => 'full'],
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
            $envBase = getenv('ALPHA_VANTAGE_BASE_URL');
            $baseUrl = is_string($envBase) && $envBase !== '' ? $envBase : self::DEFAULT_BASE_URL;
        }
        $this->baseUrl = rtrim($baseUrl, '/');
        $timeout = $config['timeout'] ?? null;
        $this->timeoutMs = (is_int($timeout) || is_float($timeout)) ? (int) $timeout : self::DEFAULT_TIMEOUT_MS;
    }

    public static function sanitizeUrl(string $url): string
    {
        return preg_replace('/([?&])apikey=[^&]*/iu', '$1apikey=REDACTED', $url) ?? $url;
    }

    /**
     * @return array{symbol:string,price:int|float,currency:string,ts:string}
     */
    public function getQuote(string $symbol): array
    {
        $apiKey = $this->requireApiKey();
        $body = $this->fetchJson([
            'function' => 'GLOBAL_QUOTE',
            'apikey' => $apiKey,
            'symbol' => $symbol,
        ]);
        $block = $body['Global Quote'] ?? null;
        $rawPrice = is_array($block) ? ($block['05. price'] ?? null) : null;
        $hasPrice = $rawPrice !== null && $rawPrice !== '' && $rawPrice !== false && $rawPrice !== 0 && $rawPrice !== 0.0;
        if (! is_array($block) || ! $hasPrice) {
            throw new AlphaVantageEquityPricesException(
                "Alpha Vantage returned no quote for symbol {$symbol}",
                self::UPSTREAM_ERROR,
            );
        }

        return $this->mapQuote($symbol, $block);
    }

    /**
     * @return list<array{ts:string,close:int|float}>
     */
    public function getHistorical(string $symbol, string $range): array
    {
        $apiKey = $this->requireApiKey();
        $cfg = self::RANGE_CONFIG[$range] ?? throw new AlphaVantageEquityPricesException(
            "Unsupported Alpha Vantage historical range: {$range}",
            self::UPSTREAM_ERROR,
        );
        $params = [
            'function' => $cfg['fn'],
            'apikey' => $apiKey,
            'symbol' => $symbol,
            'outputsize' => $cfg['outputSize'],
        ];
        if ($cfg['interval'] !== null) {
            $params['interval'] = $cfg['interval'];
        }
        $body = $this->fetchJson($params);
        if ($cfg['fn'] === 'TIME_SERIES_INTRADAY' && $cfg['interval'] !== null) {
            $series = $body['Time Series ('.$cfg['interval'].')'] ?? null;
            if (! is_array($series)) {
                return [];
            }

            return self::mapTimeSeries($series, $cfg['maxBars']);
        }
        $series = $body['Time Series (Daily)'] ?? null;
        if (! is_array($series)) {
            return [];
        }

        return self::mapTimeSeries($series, $cfg['maxBars']);
    }

    /**
     * @return list<array{symbol:string,name:string,exchange?:string,currency?:string}>
     */
    public function searchSymbol(string $query): array
    {
        $apiKey = $this->requireApiKey();
        $body = $this->fetchJson([
            'function' => 'SYMBOL_SEARCH',
            'apikey' => $apiKey,
            'keywords' => $query,
        ]);

        return self::mapMatches($body);
    }

    /**
     * @return array{symbol:string,marketCap?:int|float,peRatio?:int|float,eps?:int|float,dividendYield?:int|float,currency?:string}
     */
    public function getFundamentals(string $symbol): array
    {
        $apiKey = $this->requireApiKey();
        $body = $this->fetchJson([
            'function' => 'OVERVIEW',
            'apikey' => $apiKey,
            'symbol' => $symbol,
        ]);

        return self::mapFundamentals($symbol, $body);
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
            $envKey = getenv('ALPHA_VANTAGE_API_KEY');
            $key = is_string($envKey) ? $envKey : null;
        }
        if ($key === null || $key === '') {
            throw new AlphaVantageEquityPricesException(
                'Alpha Vantage API key not configured. Set ALPHA_VANTAGE_API_KEY or pass apiKey to createProvider().',
                self::MISSING_API_KEY,
            );
        }

        return $key;
    }

    /**
     * @param  array<string,string>  $params
     * @return array<string,mixed>
     */
    private function fetchJson(array $params): array
    {
        $url = $this->baseUrl.'/query?'.self::buildQuery($params);
        try {
            $response = $this->http->request('GET', $url, [
                'headers' => ['Accept' => 'application/json'],
                'allow_redirects' => false,
                'timeout' => $this->timeoutMs / 1000,
                'http_errors' => false,
            ]);
        } catch (Throwable) {
            throw new AlphaVantageEquityPricesException(
                'Alpha Vantage request failed.',
                self::UPSTREAM_ERROR,
            );
        }
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new AlphaVantageEquityPricesException(
                "Alpha Vantage request failed with status {$status}",
                $status === 429 ? self::RATE_LIMITED : self::UPSTREAM_ERROR,
                $status,
            );
        }
        $raw = (string) $response->getBody();
        $probe = json_decode($raw, false);
        if (json_last_error() !== JSON_ERROR_NONE || ! is_object($probe)) {
            throw new AlphaVantageEquityPricesException(
                'Alpha Vantage returned an invalid response.',
                self::UPSTREAM_ERROR,
            );
        }
        $decoded = json_decode($raw, true);
        if (! is_array($decoded)) {
            throw new AlphaVantageEquityPricesException(
                'Alpha Vantage returned an invalid response.',
                self::UPSTREAM_ERROR,
            );
        }
        self::detectRateLimit($decoded);
        self::detectUpstreamError($decoded);

        return $decoded;
    }

    /** @param array<string,mixed> $body */
    private static function detectRateLimit(array $body): void
    {
        $message = $body['Note'] ?? $body['Information'] ?? null;
        if (is_string($message) && preg_match('/thank you for using alpha vantage/iu', $message) === 1) {
            throw new AlphaVantageEquityPricesException(
                'Alpha Vantage rate limit reached. Try again shortly.',
                self::RATE_LIMITED,
            );
        }
    }

    /** @param array<string,mixed> $body */
    private static function detectUpstreamError(array $body): void
    {
        $message = $body['Error Message'] ?? null;
        if (is_string($message) && $message !== '') {
            throw new AlphaVantageEquityPricesException(
                'Alpha Vantage rejected the request.',
                self::UPSTREAM_ERROR,
            );
        }
    }

    /**
     * @param  array<string,mixed>  $block
     * @return array{symbol:string,price:int|float,currency:string,ts:string}
     */
    private function mapQuote(string $symbol, array $block): array
    {
        $price = self::parseOptionalNumber($block['05. price'] ?? null);
        if ($price === null) {
            $echoed = isset($block['01. symbol']) && is_string($block['01. symbol']) ? $block['01. symbol'] : $symbol;
            throw new AlphaVantageEquityPricesException(
                "Alpha Vantage returned no price for symbol {$echoed}",
                self::UPSTREAM_ERROR,
            );
        }
        $latestDay = $block['07. latest trading day'] ?? null;
        if (is_string($latestDay) && $latestDay !== '') {
            $ts = self::parseIsoTimestamp("{$latestDay}T00:00:00Z");
        } else {
            $ts = $this->nowIso();
        }
        if ($ts === null) {
            throw new AlphaVantageEquityPricesException(
                'Alpha Vantage returned an invalid quote timestamp.',
                self::UPSTREAM_ERROR,
            );
        }
        $resolvedSymbol = is_string($block['01. symbol'] ?? null) && $block['01. symbol'] !== ''
            ? $block['01. symbol']
            : $symbol;

        return [
            'symbol' => $resolvedSymbol,
            'price' => $price,
            'currency' => 'USD',
            'ts' => $ts,
        ];
    }

    /**
     * @param  array<mixed>  $series
     * @return list<array{ts:string,close:int|float}>
     */
    private static function mapTimeSeries(array $series, int $maxBars): array
    {
        $entries = [];
        foreach ($series as $tsKey => $ohlc) {
            $entries[] = [(string) $tsKey, $ohlc];
        }
        usort($entries, static fn (array $a, array $b): int => strcmp($a[0], $b[0]));
        if (count($entries) > $maxBars) {
            $entries = array_slice($entries, count($entries) - $maxBars);
        }
        $bars = [];
        foreach ($entries as [$tsString, $ohlc]) {
            if (! is_array($ohlc)) {
                continue;
            }
            $close = self::parseOptionalNumber($ohlc['4. close'] ?? null);
            if ($close === null) {
                continue;
            }
            $isoInput = str_contains($tsString, ' ')
                ? (preg_replace('/ /', 'T', $tsString, 1) ?? $tsString).'Z'
                : "{$tsString}T00:00:00Z";
            $ts = self::parseIsoTimestamp($isoInput);
            if ($ts === null) {
                continue;
            }
            $bars[] = ['ts' => $ts, 'close' => $close];
        }

        return $bars;
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{symbol:string,marketCap?:int|float,peRatio?:int|float,eps?:int|float,dividendYield?:int|float,currency?:string}
     */
    private static function mapFundamentals(string $symbol, array $body): array
    {
        $resolvedSymbol = is_string($body['Symbol'] ?? null) && $body['Symbol'] !== ''
            ? $body['Symbol']
            : $symbol;
        $result = ['symbol' => $resolvedSymbol];
        $marketCap = self::parseOptionalNumber($body['MarketCapitalization'] ?? null);
        if ($marketCap !== null) {
            $result['marketCap'] = $marketCap;
        }
        $peRatio = self::parseOptionalNumber($body['PERatio'] ?? null);
        if ($peRatio !== null) {
            $result['peRatio'] = $peRatio;
        }
        $eps = self::parseOptionalNumber($body['EPS'] ?? null);
        if ($eps !== null) {
            $result['eps'] = $eps;
        }
        $dividendYield = self::parseOptionalNumber($body['DividendYield'] ?? null);
        if ($dividendYield !== null) {
            $result['dividendYield'] = $dividendYield;
        }
        $currency = $body['Currency'] ?? null;
        if (is_string($currency) && $currency !== '' && $currency !== 'None') {
            $result['currency'] = $currency;
        }

        return $result;
    }

    /**
     * @param  array<string,mixed>  $body
     * @return list<array{symbol:string,name:string,exchange?:string,currency?:string}>
     */
    private static function mapMatches(array $body): array
    {
        $rows = $body['bestMatches'] ?? null;
        if (! is_array($rows) || ! array_is_list($rows)) {
            return [];
        }
        $matches = [];
        foreach ($rows as $row) {
            if (! is_array($row)) {
                continue;
            }
            $sym = $row['1. symbol'] ?? null;
            $name = $row['2. name'] ?? null;
            if (! is_string($sym) || $sym === '' || ! is_string($name) || $name === '') {
                continue;
            }
            $match = ['symbol' => $sym, 'name' => $name];
            $region = $row['4. region'] ?? null;
            if (is_string($region) && $region !== '') {
                $match['exchange'] = $region;
            }
            $currency = $row['8. currency'] ?? null;
            if (is_string($currency) && $currency !== '') {
                $match['currency'] = $currency;
            }
            $matches[] = $match;
        }

        return $matches;
    }

    private static function parseOptionalNumber(mixed $value): int|float|null
    {
        if ($value === null || $value === '' || $value === 'None') {
            return null;
        }
        if (is_int($value)) {
            return $value;
        }
        if (is_float($value)) {
            return is_finite($value) ? self::normalizeNumber($value) : null;
        }
        if (! is_string($value)) {
            return null;
        }
        $trimmed = trim($value);
        if ($trimmed === '') {
            return 0;
        }
        if (! is_numeric($trimmed)) {
            return null;
        }
        $parsed = (float) $trimmed;

        return is_finite($parsed) ? self::normalizeNumber($parsed) : null;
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
        $totalMs = (int) floor($nowSec * 1000.0);
        $sec = intdiv($totalMs, 1000);
        $rem = $totalMs % 1000;
        if ($rem < 0) {
            $sec--;
            $rem += 1000;
        }
        $dt = (new DateTimeImmutable('@'.$sec))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').sprintf('.%03dZ', $rem);
    }

    /** @param array<string,string> $params */
    private static function buildQuery(array $params): string
    {
        return str_replace(['~', '%2A'], ['%7E', '*'], http_build_query($params, '', '&', PHP_QUERY_RFC1738));
    }
}
