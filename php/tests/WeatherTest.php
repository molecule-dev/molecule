<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Weather\OpenMeteo;
use Molecule\Weather\OpenWeather;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class WeatherTest extends TestCase
{
    /** @return iterable<string,array{string,array<string,mixed>}> */
    public static function providers(): iterable
    {
        $node = new Process(['node', __DIR__.'/published/weather.mjs'], null, ['TZ' => 'UTC']);
        $data = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        foreach ($data as $name => $case) {
            yield $name => [$name, $case];
        }
    }

    /** @param array<string,mixed> $case */
    #[DataProvider('providers')]
    public function test_weather_forecasts(string $name, array $case): void
    {
        $all = new Response(200, [], json_encode(['current' => $case['current']] + $case['data'], JSON_THROW_ON_ERROR));
        $fallback = new Response(200, [], json_encode($case['data'], JSON_THROW_ON_ERROR));
        $stack = HandlerStack::create(new MockHandler([$all, $all, $all, $fallback]));
        $history = [];
        $stack->push(Middleware::history($history));
        $http = new Client(['handler' => $stack]);
        $provider = $name === 'openweather' ? new OpenWeather($http, 'fixture', 'https://weather.invalid') : new OpenMeteo($http, 'fixture', 'https://weather.invalid');
        foreach ($case['codes'] as $code => $summary) {
            self::assertSame($summary, $provider::summarizeWmoCode($code));
        }
        foreach ($case['mapping'] ?? [] as $source => $code) {
            self::assertSame($code, OpenWeather::owmCodeToWmoCode($source));
        }
        $location = $case['location'];
        self::assertEquals($case['readings'], [$provider->getCurrent($location), $provider->getForecast($location, 1), $provider->getHourly($location, 1)]);
        self::assertEquals($case['fallback'], $provider->getCurrent($location));
        self::assertIsArray($history);
        self::assertSame($case['calls'], array_map(static fn ($record) => (string) $record['request']->getUri(), $history));
    }
}
