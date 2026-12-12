<?php

declare(strict_types=1);

namespace Molecule\VendorTests;

use Illuminate\Http\Client\Factory;
use Molecule\Providers\Ecb;
use Molecule\Providers\OpenExchange;
use PHPUnit\Framework\TestCase;

final class FxRatesTest extends TestCase
{
    public function test_live_ecb(): void
    {
        $fx = new Ecb(new Factory);
        $rates = $fx->getDailyRates();
        self::assertSame('EUR', $rates['pivot']);
        self::assertGreaterThan(0, $rates['rates']['USD']);
        self::assertEqualsWithDelta(1, $fx->getRate('EUR', 'USD') * $fx->getRate('USD', 'EUR'), 1.0e-12);
    }

    public function test_live_openexchange(): void
    {
        $fx = new OpenExchange(new Factory, appId: (string) getenv('OPENEXCHANGE_APP_ID'));
        $rates = $fx->getDailyRates();
        self::assertSame('USD', $rates['pivot']);
        self::assertGreaterThan(0, $rates['rates']['EUR']);
        self::assertEqualsWithDelta(1, $fx->getRate('EUR', 'USD') * $fx->getRate('USD', 'EUR'), 1.0e-12);
    }
}
