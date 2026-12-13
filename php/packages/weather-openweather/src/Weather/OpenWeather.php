<?php

declare(strict_types=1);

namespace Molecule\Weather;

use RuntimeException;

final readonly class OpenWeather extends Forecast
{
    public static function owmCodeToWmoCode(int $code): int
    {
        return match ($code) {
            300,310,313 => 51,302,312,314 => 55,500 => 61,502,503,504 => 65,511 => 66,520 => 80,521 => 81,522,531 => 82,600 => 71,602 => 75,611,612,613,615,616 => 67,620 => 85,621,622 => 86,801 => 1,802 => 2,803,804 => 3,
            default => match (intdiv($code, 100)) {
                2 => 95,3 => 53,5 => 63,6 => 73,7 => 45,default => 0
            }
        };
    }

    protected function load(array $location, string $kind, int $limit): array
    {
        if ($this->apiKey === '') {
            throw new RuntimeException('OpenWeather API key is not configured. Set OPENWEATHER_API_KEY or pass `apiKey` to createProvider().');
        }
        $exclude = implode(',', array_diff(['current', 'minutely', 'hourly', 'daily'], [$kind]));
        $data = $this->request(($this->baseUrl ?? 'https://api.openweathermap.org/data/3.0').'/onecall', ['lat' => $location['lat'], 'lon' => $location['lon'], 'appid' => $this->apiKey, 'units' => 'metric', 'exclude' => $exclude]);
        $rows = $kind === 'current' ? [$data['current'] ?? $data['hourly'][0] ?? throw new RuntimeException('OpenWeather response did not include a current weather block')] : $data[$kind] ?? [];
        $out = [];
        foreach (array_slice($rows, 0, max(0, $limit)) as $row) {
            $time = gmdate('Y-m-d\TH:i:s.000\Z', $row['dt']);
            $code = self::owmCodeToWmoCode($row['weather'][0]['id'] ?? 800);
            $wind = ['speedKmh' => $row['wind_speed'] * 3.6, 'directionDeg' => $row['wind_deg'] ?? null];
            if (isset($row['wind_gust'])) {
                $wind['gustKmh'] = $row['wind_gust'] * 3.6;
            }
            $daily = $kind === 'daily';
            $fields = $daily ? ['date' => $time, 'temperatureMinC' => $row['temp']['min'], 'temperatureMaxC' => $row['temp']['max'], 'feelsLikeMinC' => min($row['feels_like']), 'feelsLikeMaxC' => max($row['feels_like'])] : ['time' => $time, 'temperatureC' => $row['temp'], 'feelsLikeC' => $row['feels_like']];
            $out[] = $fields + ['humidity' => $row['humidity'], 'precipitationMm' => $daily ? ($row['rain'] ?? 0) + ($row['snow'] ?? 0) : ($row['rain']['1h'] ?? 0) + ($row['snow']['1h'] ?? 0), 'wind' => $wind, 'code' => $code, 'summary' => self::summarizeWmoCode($code)];
        }

        return $out;
    }
}
