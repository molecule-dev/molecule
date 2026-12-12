<?php

declare(strict_types=1);

namespace Molecule\VendorTests;

use Molecule\Providers\GoogleMaps;
use PHPUnit\Framework\TestCase;

final class GoogleMapsTest extends TestCase
{
    public function test_live_google_maps(): void
    {
        try {
            $locations = (new GoogleMaps)->geocode('Vienna, Austria');
        } catch (\Throwable $error) {
            self::fail('Google Maps geocoding failed ('.get_class($error).').');
        }
        self::assertNotEmpty($locations);
        self::assertEqualsWithDelta(48.21, $locations[0]['lat'], 0.2);
        self::assertEqualsWithDelta(16.37, $locations[0]['lng'], 0.2);
        self::assertSame('AT', $locations[0]['components']['countryCode']);
    }
}
