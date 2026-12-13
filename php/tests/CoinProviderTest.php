<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Client\Factory;
use Illuminate\Http\Client\Request;
use Molecule\Bonds;
use Molecule\Core\CryptoPrices;
use Molecule\Providers\CoinGecko;
use Molecule\Providers\CoinHttpError;
use Molecule\Providers\CoinMarketCap;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class CoinProviderTest extends TestCase
{
    public function test_coingecko(): void
    {
        $this->compare('coingecko');
    }

    public function test_coinmarketcap(): void
    {
        $this->compare('coinmarketcap');
    }

    private function compare(string $kind): void
    {
        $ref = json_decode((new Process(['node', __DIR__.'/published/coins.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $prices = new CryptoPrices(new Bonds);
        foreach ($ref['results'][$kind] as $case) {
            $http = new Factory;
            $http->preventStrayRequests();
            $http->fake(static function (Request $request) use ($case) {
                self::assertSame('GET', $request->method());
                self::assertSame($case['url'], $request->url());
                foreach ($case['headers'] as $name => $value) {
                    self::assertSame([$value], $request->header($name));
                }

                return Factory::response($case['body'], $case['status'], ['Retry-After' => '19.7']);
            });
            $prices->setProvider($kind === 'coingecko' ? new CoinGecko($http, 'testing', 'https://example.test') : new CoinMarketCap($http, 'testing', 'https://example.test', clock: static fn (): float => $ref['now'] / 1000));
            try {
                $actual = $prices->{$case['method']}(...$case['args']);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], $actual);
            } catch (\RuntimeException $error) {
                self::assertSame($case['error'] ?? null, $error->getMessage());
                if ($case['status'] !== 200) {
                    self::assertInstanceOf(CoinHttpError::class, $error);
                    self::assertSame($case['status'], $error->status);
                    self::assertSame($case['retry'], $error->retryAfterSeconds);
                }
            }
            $http->assertSentCount(1);
        }
    }
}
