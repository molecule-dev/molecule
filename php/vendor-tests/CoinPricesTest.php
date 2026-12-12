<?php

declare(strict_types=1);

namespace Molecule\VendorTests;

use Illuminate\Http\Client\Factory;
use Molecule\Providers\CoinGecko;
use Molecule\Providers\CoinMarketCap;
use PHPUnit\Framework\TestCase;

final class CoinPricesTest extends TestCase
{
    public function test_live_coingecko(): void
    {
        $fx = new CoinGecko(new Factory, getenv('COINGECKO_API_KEY') ?: null);
        $quote = $fx->getPrice('bitcoin');
        self::assertSame('bitcoin', $quote['id']);
        self::assertSame('usd', $quote['vsCurrency']);
        self::assertGreaterThan(0, $quote['price']);
    }

    public function test_live_coinmarketcap(): void
    {
        $fx = new CoinMarketCap(new Factory, (string) getenv('COINMARKETCAP_API_KEY'));
        $quote = $fx->getPrice('1');
        self::assertSame('1', $quote['id']);
        self::assertSame('usd', $quote['vsCurrency']);
        self::assertGreaterThan(0, $quote['price']);
    }
}
