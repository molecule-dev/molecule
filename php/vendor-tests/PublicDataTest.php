<?php

declare(strict_types=1);

namespace Molecule\VendorTests;

use GuzzleHttp\Client;
use Molecule\Providers\BraveWebSearch;
use Molecule\Providers\Mapbox;
use PHPUnit\Framework\TestCase;

final class PublicDataTest extends TestCase
{
    public function test_live_brave(): void
    {
        $provider = new BraveWebSearch(new Client, (string) getenv('BRAVE_SEARCH_API_KEY'));
        $response = $provider->search('Laravel documentation', ['count' => 2]);
        self::assertNotEmpty($response['results']);
        self::assertNotEmpty($response['results'][0]['title']);
        self::assertStringStartsWith('https://', $response['results'][0]['url']);
    }

    public function test_live_mapbox(): void
    {
        $provider = new Mapbox(new Client, (string) getenv('MAPBOX_ACCESS_TOKEN'));
        $features = $provider->geocode('Vienna, Austria');
        self::assertNotEmpty($features);
        self::assertEqualsWithDelta(48.21, $features[0]['lat'], 0.2);
        self::assertEqualsWithDelta(16.37, $features[0]['lng'], 0.2);
        self::assertSame('AT', $features[0]['components']->countryCode);
    }
}
