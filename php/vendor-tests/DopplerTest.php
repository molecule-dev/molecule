<?php

declare(strict_types=1);

namespace Molecule\VendorTests;

use Illuminate\Http\Client\Factory;
use Molecule\Providers\Doppler;
use PHPUnit\Framework\TestCase;

final class DopplerTest extends TestCase
{
    public function test_live_secret_map(): void
    {
        $provider = new Doppler(new Factory, fallbackToEnv: false);
        self::assertTrue($provider->isAvailable());
        self::assertNull($provider->get('MOLECULE_TEST_MISSING_'.bin2hex(random_bytes(10))));
    }
}
