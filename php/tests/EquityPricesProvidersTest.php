<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Request;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\EquityPrices;
use Molecule\Providers\AlphaVantageEquityPrices;
use Molecule\Providers\AlphaVantageEquityPricesException;
use Molecule\Providers\IexEquityPrices;
use Molecule\Providers\IexEquityPricesException;
use Molecule\Providers\PolygonEquityPrices;
use Molecule\Providers\PolygonEquityPricesException;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use Symfony\Component\Process\Process;

final class EquityPricesProvidersTest extends TestCase
{
    /** @var array<string,mixed>|null */
    private static ?array $reference = null;

    public function test_equity_prices_alpha_vantage(): void
    {
        $this->runContractSuite('alpha-vantage');
        $this->assertEnvDefaults(
            'ALPHA_VANTAGE_API_KEY',
            'ALPHA_VANTAGE_BASE_URL',
            'av-env-key',
            'https://env.av.test/',
            static fn (Client $http, callable $clock): AlphaVantageEquityPrices => new AlphaVantageEquityPrices([], $http, $clock(...)),
            static fn (EquityPrices $svc): mixed => $svc->getQuote('AAPL'),
            ['Global Quote' => ['01. symbol' => 'AAPL', '05. price' => '189.4200', '07. latest trading day' => '2026-04-30']],
            'https://env.av.test/query?function=GLOBAL_QUOTE&apikey=av-env-key&symbol=AAPL',
        );
    }

    public function test_equity_prices_iex(): void
    {
        $this->runContractSuite('iex');
        $this->assertEnvDefaults(
            'IEX_API_KEY',
            'IEX_BASE_URL',
            'iex-env-token',
            'https://env.iex.test/stable/',
            static fn (Client $http, callable $clock): IexEquityPrices => new IexEquityPrices([], $http, $clock(...)),
            static fn (EquityPrices $svc): mixed => $svc->getQuote('AAPL'),
            ['symbol' => 'AAPL', 'latestPrice' => 189.42, 'currency' => 'USD', 'latestUpdate' => 1_745_000_000_000],
            'https://env.iex.test/stable/stock/AAPL/quote?token=iex-env-token',
        );
    }

    public function test_equity_prices_polygon(): void
    {
        $this->runContractSuite('polygon');
        $this->assertEnvDefaults(
            'POLYGON_API_KEY',
            'POLYGON_BASE_URL',
            'poly-env-key',
            'https://env.polygon.test/',
            static fn (Client $http, callable $clock): PolygonEquityPrices => new PolygonEquityPrices([], $http, $clock(...)),
            static fn (EquityPrices $svc): mixed => $svc->getQuote('AAPL'),
            ['status' => 'OK', 'ticker' => 'AAPL', 'results' => ['p' => 189.42, 't' => 1_777_579_200_000_000_000]],
            'https://env.polygon.test/v2/last/trade/AAPL?apiKey=poly-env-key',
        );
    }

    private function runContractSuite(string $slug): void
    {
        $ref = self::loadReference();
        /** @var float|int $nowMs */
        $nowMs = $ref['now'];
        $clock = static fn (): float => ((float) $nowMs) / 1000.0;
        /** @var array{sanitized:list<array{input:string,output:string}>,cases:list<array<string,mixed>>} $suite */
        $suite = $ref['providers'][$slug];

        foreach ($suite['sanitized'] as $sample) {
            $actual = match ($slug) {
                'alpha-vantage' => AlphaVantageEquityPrices::sanitizeUrl($sample['input']),
                'iex' => IexEquityPrices::sanitizeUrl($sample['input']),
                'polygon' => PolygonEquityPrices::sanitizeUrl($sample['input']),
                default => throw new \InvalidArgumentException("Unknown slug: {$slug}"),
            };
            self::assertSame($sample['output'], $actual, "{$slug} sanitizeUrl mismatch for {$sample['input']}");
        }

        foreach ($suite['cases'] as $case) {
            $id = (string) $case['id'];
            $savedEnv = [];
            /** @var list<string> $clearEnv */
            $clearEnv = $case['clearEnv'];
            foreach ($clearEnv as $envKey) {
                $existing = getenv($envKey);
                $savedEnv[$envKey] = $existing === false ? null : $existing;
                putenv($envKey);
            }

            try {
                $queue = [];
                /** @var list<array<string,mixed>> $responses */
                $responses = $case['responses'];
                foreach ($responses as $spec) {
                    if (! empty($spec['networkError'])) {
                        $queue[] = new ConnectException('Connection refused', new Request('GET', 'https://example.invalid'));
                    } else {
                        $status = is_int($spec['status'] ?? null) ? $spec['status'] : 200;
                        /** @var array<string,string> $headers */
                        $headers = is_array($spec['headers'] ?? null) ? $spec['headers'] : [];
                        $body = (string) ($spec['rawBody'] ?? '{}');
                        $queue[] = new Response($status, $headers, $body);
                    }
                }

                $history = [];
                $stack = HandlerStack::create(new MockHandler($queue));
                $stack->push(Middleware::history($history));
                $http = new Client(['handler' => $stack]);

                /** @var array<string,mixed> $config */
                $config = $case['config'];
                $provider = match ($slug) {
                    'alpha-vantage' => new AlphaVantageEquityPrices($config, $http, $clock),
                    'iex' => new IexEquityPrices($config, $http, $clock),
                    'polygon' => new PolygonEquityPrices($config, $http, $clock),
                    default => throw new \InvalidArgumentException("Unknown slug: {$slug}"),
                };

                $service = new EquityPrices(new Bonds);
                $service->setProvider($provider);

                $method = (string) $case['method'];
                /** @var list<mixed> $args */
                $args = $case['args'];

                try {
                    $actual = match ($method) {
                        'getQuote' => $service->getQuote($args[0]),
                        'getHistorical' => $service->getHistorical($args[0], $args[1]),
                        'getFundamentals' => $service->getFundamentals($args[0]),
                        'searchSymbol' => $service->searchSymbol($args[0]),
                        'listSupportedExchanges' => $service->listSupportedExchanges(),
                        default => throw new \InvalidArgumentException("Unknown method: {$method}"),
                    };
                    self::assertArrayHasKey('result', $case, "{$slug}/{$id} succeeded unexpectedly");
                    self::assertSame($case['result'], $actual, "{$slug}/{$id} result parity mismatch");
                } catch (AlphaVantageEquityPricesException|IexEquityPricesException|PolygonEquityPricesException $error) {
                    self::assertArrayHasKey('error', $case, "{$slug}/{$id} threw unexpected error: {$error->getMessage()}");
                    /** @var array{message:string,cause:array<string,mixed>|null} $expectedError */
                    $expectedError = $case['error'];
                    self::assertSame($expectedError['message'], $error->getMessage(), "{$slug}/{$id} error message mismatch");
                    self::assertSame($expectedError['cause'], $error->cause, "{$slug}/{$id} error cause mismatch");

                    $apiKey = is_string($config['apiKey'] ?? null) ? $config['apiKey'] : null;
                    if ($apiKey !== null && $apiKey !== '') {
                        self::assertStringNotContainsString($apiKey, $error->getMessage(), "{$slug}/{$id} leaked API key");
                    }
                    if ($error instanceof PolygonEquityPricesException) {
                        $expectedRetry = is_array($expectedError['cause']) && array_key_exists('retryAfterSeconds', $expectedError['cause'])
                            ? $expectedError['cause']['retryAfterSeconds']
                            : null;
                        self::assertSame($expectedRetry, $error->retryAfterSeconds, "{$slug}/{$id} retryAfterSeconds mismatch");
                    }
                }

                /** @var list<array{method:string,url:string,headers:array<string,string>,redirect:string}> $expectedRequests */
                $expectedRequests = $case['requests'];
                self::assertIsArray($history);
                self::assertCount(count($expectedRequests), $history, "{$slug}/{$id} HTTP request count mismatch");
                foreach ($expectedRequests as $index => $expectedReq) {
                    /** @var array{request:RequestInterface,options:array<string,mixed>} $record */
                    $record = $history[$index];
                    $actualReq = $record['request'];
                    self::assertSame($expectedReq['method'], $actualReq->getMethod(), "{$slug}/{$id} req #{$index} method");
                    self::assertSame($expectedReq['url'], (string) $actualReq->getUri(), "{$slug}/{$id} req #{$index} URL");
                    foreach ($expectedReq['headers'] as $headerName => $headerVal) {
                        self::assertSame([$headerVal], $actualReq->getHeader($headerName), "{$slug}/{$id} req #{$index} header {$headerName}");
                    }
                    if ($expectedReq['redirect'] === 'manual') {
                        self::assertFalse($record['options']['allow_redirects'] ?? true, "{$slug}/{$id} req #{$index} must disable redirects");
                    }
                }
            } finally {
                foreach ($savedEnv as $envKey => $oldValue) {
                    if ($oldValue === null) {
                        putenv($envKey);
                    } else {
                        putenv("{$envKey}={$oldValue}");
                    }
                }
            }
        }
    }

    /**
     * @param  callable(Client, callable():float):object  $makeProvider
     * @param  callable(EquityPrices):mixed  $invoke
     * @param  array<string,mixed>  $body
     */
    private function assertEnvDefaults(
        string $keyEnv,
        string $baseEnv,
        string $keyVal,
        string $baseVal,
        callable $makeProvider,
        callable $invoke,
        array $body,
        string $expectedUrl,
    ): void {
        $prevKey = getenv($keyEnv);
        $prevBase = getenv($baseEnv);
        putenv("{$keyEnv}={$keyVal}");
        putenv("{$baseEnv}={$baseVal}");

        try {
            $history = [];
            $stack = HandlerStack::create(new MockHandler([
                new Response(200, [], json_encode($body, JSON_THROW_ON_ERROR)),
            ]));
            $stack->push(Middleware::history($history));
            $http = new Client(['handler' => $stack]);
            $clock = static fn (): float => 1_777_579_200.0;

            $service = new EquityPrices(new Bonds);
            $service->setProvider($makeProvider($http, $clock));
            $invoke($service);

            self::assertIsArray($history);
            self::assertCount(1, $history);
            /** @var array{request:RequestInterface} $entry */
            $entry = $history[0];
            self::assertSame($expectedUrl, (string) $entry['request']->getUri());
        } finally {
            if ($prevKey === false) {
                putenv($keyEnv);
            } else {
                putenv("{$keyEnv}={$prevKey}");
            }
            if ($prevBase === false) {
                putenv($baseEnv);
            } else {
                putenv("{$baseEnv}={$prevBase}");
            }
        }
    }

    /** @return array<string,mixed> */
    private static function loadReference(): array
    {
        if (self::$reference === null) {
            $process = new Process(['node', __DIR__.'/published/equity-prices-providers.mjs'], null, ['TZ' => 'UTC']);
            /** @var array<string,mixed> $decoded */
            $decoded = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            self::$reference = $decoded;
        }

        return self::$reference;
    }
}
