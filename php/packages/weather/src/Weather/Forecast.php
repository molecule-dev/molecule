<?php

declare(strict_types=1);

namespace Molecule\Weather;

use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

abstract readonly class Forecast
{
    public function __construct(protected ClientInterface $http, protected string $apiKey = '', protected ?string $baseUrl = null, protected float $timeout = 10) {}

    public static function summarizeWmoCode(int $code): string
    {
        return match ($code) {
            0 => 'Clear sky',1 => 'Mainly clear',2 => 'Partly cloudy',3 => 'Overcast',45,48 => 'Fog',51 => 'Light drizzle',53 => 'Moderate drizzle',55 => 'Dense drizzle',56,57 => 'Freezing drizzle',61 => 'Light rain',63 => 'Moderate rain',65 => 'Heavy rain',66,67 => 'Freezing rain',71 => 'Light snow',73 => 'Moderate snow',75 => 'Heavy snow',77 => 'Snow grains',80 => 'Light rain showers',81 => 'Moderate rain showers',82 => 'Violent rain showers',85 => 'Light snow showers',86 => 'Heavy snow showers',95 => 'Thunderstorm',96,99 => 'Thunderstorm with hail',default => 'Unknown'
        };
    }

    /** @param array<string,mixed> $location
     * @return array<string,mixed> */
    public function getCurrent(array $location): array
    {
        $items = $this->load($location, 'current', 1);

        return $items[0] ?? throw new RuntimeException('Weather response did not include a current weather block');
    }

    /** @param array<string,mixed> $location
     * @return list<array<string,mixed>> */
    public function getHourly(array $location, ?int $hours = null): array
    {
        return $this->load($location, 'hourly', $hours ?? 24);
    }

    /** @param array<string,mixed> $location
     * @return list<array<string,mixed>> */
    public function getForecast(array $location, ?int $days = null): array
    {
        return $this->load($location, 'daily', $days ?? 7);
    }

    /** @param array<string,mixed> $location
     * @return list<array<string,mixed>> */
    abstract protected function load(array $location, string $kind, int $limit): array;

    /** @param array<string,mixed> $query
     * @return array<string,mixed> */
    protected function request(string $url, array $query): array
    {
        try {
            $response = $this->http->request('GET', $url, ['query' => $query, 'timeout' => $this->timeout, 'allow_redirects' => false, 'http_errors' => false]);
        } catch (Throwable) {
            // HTTP client exceptions may contain a private query string.
            throw new RuntimeException('Weather service unavailable');
        }
        if ($response->getStatusCode() !== 200) {
            throw new RuntimeException('Weather service returned HTTP '.$response->getStatusCode());
        }

        return json_decode((string) $response->getBody(), true, flags: JSON_THROW_ON_ERROR);
    }
}
