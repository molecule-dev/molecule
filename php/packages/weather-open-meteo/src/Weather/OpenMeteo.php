<?php

declare(strict_types=1);

namespace Molecule\Weather;

use DateTimeImmutable;
use DateTimeZone;
use RuntimeException;

final readonly class OpenMeteo extends Forecast
{
    private const HOURLY = ['temperature_2m', 'apparent_temperature', 'relative_humidity_2m', 'precipitation', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'weather_code'];

    private const DAILY = ['temperature_2m_min', 'temperature_2m_max', 'apparent_temperature_min', 'apparent_temperature_max', 'relative_humidity_2m_mean', 'precipitation_sum', 'wind_speed_10m_max', 'wind_direction_10m_dominant', 'wind_gusts_10m_max', 'weather_code'];

    protected function load(array $location, string $kind, int $limit): array
    {
        $daily = $kind === 'daily';
        $query = ['latitude' => $location['lat'], 'longitude' => $location['lon'], 'timezone' => $location['timezone'] ?? 'auto'];
        if ($this->apiKey !== '') {
            $query['apikey'] = $this->apiKey;
        }
        $query[$kind] = implode(',', $daily ? self::DAILY : self::HOURLY);
        if ($kind !== 'current') {
            $query['forecast_days'] = $daily ? $limit : max(1, ceil($limit / 24));
        }
        $data = $this->request(($this->baseUrl ?? 'https://api.open-meteo.com/v1').'/forecast', $query);
        if ($kind === 'current' && isset($data['current'])) {
            return [$this->normalize($data['current'], false)];
        }
        $series = $data[$daily ? 'daily' : 'hourly'] ?? [];
        if ($kind === 'current' && empty($series['time'])) {
            throw new RuntimeException('Open-Meteo response did not include a current weather block');
        }
        $out = [];
        foreach (array_slice($series['time'] ?? [], 0, max(0, $limit)) as $i => $time) {
            $out[] = $this->normalize(array_map(static fn ($field) => $field[$i] ?? null, $series), $daily);
        }

        return $out;
    }

    /** @param array<string,mixed> $row
     * @return array<string,mixed> */
    private function normalize(array $row, bool $daily): array
    {
        $utc = new DateTimeZone('UTC');
        $time = (new DateTimeImmutable($row['time'], $utc))->setTimezone($utc)->format('Y-m-d\TH:i:s.v\Z');
        $fields = $daily ? ['date' => $time, 'temperatureMinC' => $row['temperature_2m_min'], 'temperatureMaxC' => $row['temperature_2m_max'], 'feelsLikeMinC' => $row['apparent_temperature_min'], 'feelsLikeMaxC' => $row['apparent_temperature_max']] : ['time' => $time, 'temperatureC' => $row['temperature_2m'], 'feelsLikeC' => $row['apparent_temperature']];
        $wind = ['speedKmh' => $row[$daily ? 'wind_speed_10m_max' : 'wind_speed_10m'], 'directionDeg' => $row[$daily ? 'wind_direction_10m_dominant' : 'wind_direction_10m']];
        $gust = $row[$daily ? 'wind_gusts_10m_max' : 'wind_gusts_10m'] ?? null;
        if ($gust !== null) {
            $wind['gustKmh'] = $gust;
        }

        return $fields + ['humidity' => $row[$daily ? 'relative_humidity_2m_mean' : 'relative_humidity_2m'], 'precipitationMm' => $row[$daily ? 'precipitation_sum' : 'precipitation'], 'wind' => $wind, 'code' => $row['weather_code'], 'summary' => self::summarizeWmoCode($row['weather_code'])];
    }
}
