<?php

declare(strict_types=1);

namespace Molecule\VendorTests;

use GuzzleHttp\Client;
use Molecule\Weather\OpenMeteo;
use Molecule\Weather\OpenWeather;
use PHPUnit\Framework\TestCase;

final class WeatherTest extends TestCase
{
    public function test_live_open_meteo(): void
    {
        $current = (new OpenMeteo(new Client))->getCurrent(['lat' => 48.2, 'lon' => 16.3]);
        self::assertIsNumeric($current['temperatureC']);
        self::assertNotEmpty($current['summary']);
    }

    public function test_live_open_weather(): void
    {
        $current = (new OpenWeather(new Client, (string) getenv('OPENWEATHER_API_KEY')))->getCurrent(['lat' => 48.2, 'lon' => 16.3]);
        self::assertIsNumeric($current['temperatureC']);
        self::assertNotEmpty($current['summary']);
    }
}
