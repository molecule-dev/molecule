<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;

abstract readonly class OsmClient
{
    protected const ?string SERVICE = null;

    /** @param array<string,mixed> $config */
    public function __construct(protected array $config = [], private ClientInterface $http = new Client) {}

    /** @param array<string,mixed> $params
     * @param array<string,string> $headers
     * @return array<mixed> */
    protected function fetch(string $base, string $path, array $params, array $headers = []): array
    {
        $query = str_replace('%2A', '*', http_build_query($params, '', '&'));
        $response = $this->http->request('GET', $base.'/'.$path.'?'.$query, ['headers' => $headers + ['Accept' => 'application/json'], 'timeout' => ($this->config['timeout'] ?? 10000) / 1000, 'http_errors' => false]);
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException((static::SERVICE ?? (new \ReflectionClass($this))->getShortName())." API request failed with status $status");
        }

        return json_decode((string) $response->getBody(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @param array{lat:float,lng:float} $from
     * @param array{lat:float,lng:float} $to */
    public function distance(array $from, array $to, ?string $unit = null): float
    {
        $a = sin(deg2rad($to['lat'] - $from['lat']) / 2) ** 2 + cos(deg2rad($from['lat'])) * cos(deg2rad($to['lat'])) * sin(deg2rad($to['lng'] - $from['lng']) / 2) ** 2;

        return 6371 * 2 * atan2(sqrt($a), sqrt(max(0, 1 - $a))) * ($unit === 'mi' ? 0.621371 : 1);
    }

    /** @param array<string,mixed> $result
     * @return array<string,mixed> */
    protected function suggest(array $result, ?string $name = null): array
    {
        $c = $result['components'];
        $second = array_filter([$c['city'] ?? null, $c['state'] ?? $c['stateCode'] ?? null, $c['country'] ?? null]);

        return ['placeId' => $result['placeId'] ?? 'photon:'.$result['lat'].','.$result['lng'], 'mainText' => $name ?? $c['street'] ?? explode(',', $result['formattedAddress'])[0], 'secondaryText' => implode(', ', $second), 'description' => $result['formattedAddress'], 'location' => ['lat' => $result['lat'], 'lng' => $result['lng']]];
    }
}
