<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final readonly class Mapbox
{
    public function __construct(private ClientInterface $http, #[\SensitiveParameter] private string $accessToken, private ?string $language = null, private ?string $country = null, private int $timeout = 10000, private string $baseUrl = 'https://api.mapbox.com') {}

    /** @param array<string,mixed> $params
     * @return array<string,mixed> */
    private function fetch(string $path, array $params): array
    {
        try {
            $response = $this->http->request('GET', $this->baseUrl.'/search/'.$path, [
                'query' => $params, 'allow_redirects' => false, 'http_errors' => false, 'timeout' => $this->timeout / 1000]);
        } catch (Throwable) {
            throw new RuntimeException('Mapbox API request failed');
        }
        if ($response->getStatusCode() < 200 || $response->getStatusCode() >= 300) {
            throw new RuntimeException('Mapbox API request failed with status '.$response->getStatusCode());
        }

        return json_decode((string) $response->getBody(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @param array<string,mixed> $feature
     * @return array<string,mixed> */
    private static function map(array $feature): array
    {
        [$lng,$lat] = $feature['geometry']['coordinates'];
        $p = $feature['properties'];
        $ctx = $p['context'] ?? [];
        $components = array_filter([
            'streetNumber' => $ctx['address']['address_number'] ?? $ctx['address']['street_number'] ?? null,
            'street' => $ctx['street']['name'] ?? $ctx['address']['name'] ?? null,
            'city' => $ctx['place']['name'] ?? null, 'state' => $ctx['region']['name'] ?? null, 'stateCode' => $ctx['region']['region_code'] ?? null,
            'country' => $ctx['country']['name'] ?? null, 'countryCode' => isset($ctx['country']['country_code']) ? strtoupper($ctx['country']['country_code']) : null,
            'postalCode' => $ctx['postcode']['name'] ?? null, 'county' => $ctx['district']['name'] ?? null, 'neighborhood' => $ctx['neighborhood']['name'] ?? null,
        ], static fn ($value) => $value !== null);
        $result = compact('lat', 'lng') + ['formattedAddress' => $p['full_address'] ?? $p['place_formatted'] ?? $p['name'], 'components' => (object) $components, 'placeId' => $p['mapbox_id']];
        if (isset($feature['bbox'])) {
            [$west,$south,$east,$north] = $feature['bbox'];
            $result['bounds'] = ['northeast' => ['lat' => $north, 'lng' => $east], 'southwest' => ['lat' => $south, 'lng' => $west]];
        }

        return $result;
    }

    /** @return list<array<string,mixed>> */
    public function geocode(string $address): array
    {
        $params = ['q' => $address, 'access_token' => $this->accessToken];
        if ($this->language) {
            $params['language'] = $this->language;
        }
        if ($this->country) {
            $params['country'] = $this->country;
        }

        return array_values(array_map(self::map(...), $this->fetch('geocode/v6/forward', $params)['features'] ?? []));
    }

    /** @return list<array<string,mixed>> */
    public function reverseGeocode(float $lat, float $lng): array
    {
        $params = ['longitude' => $lng, 'latitude' => $lat, 'access_token' => $this->accessToken];
        if ($this->language) {
            $params['language'] = $this->language;
        }

        return array_values(array_map(self::map(...), $this->fetch('geocode/v6/reverse', $params)['features'] ?? []));
    }

    /** @param array{lat:float,lng:float} $from
     * @param array{lat:float,lng:float} $to */
    public function distance(array $from, array $to, ?string $unit = null): float
    {
        $dLat = deg2rad($to['lat'] - $from['lat']);
        $dLng = deg2rad($to['lng'] - $from['lng']);
        $a = sin($dLat / 2) ** 2 + cos(deg2rad($from['lat'])) * cos(deg2rad($to['lat'])) * sin($dLng / 2) ** 2;

        return 6371 * 2 * atan2(sqrt($a), sqrt(1 - $a)) * ($unit === 'mi' ? 0.621371 : 1);
    }

    /** @param array<string,mixed>|null $options
     * @return list<array<string,string>> */
    public function autocomplete(string $query, ?array $options = null): array
    {
        $params = ['q' => $query, 'access_token' => $this->accessToken];
        if ($lang = $options['language'] ?? $this->language) {
            $params['language'] = $lang;
        }
        if (! empty($options['countries'])) {
            $params['country'] = implode(',', $options['countries']);
        } elseif ($this->country) {
            $params['country'] = $this->country;
        }
        if ($location = $options['location'] ?? null) {
            $params['proximity'] = $location['lng'].','.$location['lat'];
        }
        if (isset($options['limit'])) {
            $params['limit'] = min(10, $options['limit']);
        }
        if (! empty($options['sessionToken'])) {
            $params['session_token'] = $options['sessionToken'];
        }
        $results = [];
        foreach ($this->fetch('searchbox/v1/suggest', $params)['suggestions'] ?? [] as $s) {
            $results[] = ['placeId' => $s['mapbox_id'], 'mainText' => $s['name'], 'secondaryText' => $s['place_formatted'] ?? $s['full_address'] ?? '', 'description' => $s['full_address'] ?? $s['place_formatted'] ?? $s['name']];
        }

        return $results;
    }
}
