<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OsmClient;
use RuntimeException;

final readonly class GoogleMaps extends OsmClient
{
    protected const ?string SERVICE = 'Google Maps';

    /** @param array<string,mixed> $params
     * @return array<string,mixed> */
    private function request(string $path, string $service, array $params): array
    {
        $key = $this->config['apiKey'] ?? getenv('GOOGLE_MAPS_API_KEY');
        if (! $key) {
            throw new RuntimeException('GOOGLE_MAPS_API_KEY environment variable is required for the Google geolocation provider.');
        }
        $query = array_replace(['key' => $key, 'language' => $this->config['language'] ?? null, 'region' => $this->config['region'] ?? null], $params);
        $base = rtrim($this->config['baseUrl'] ?? 'https://maps.googleapis.com', '/');
        $data = $this->fetch($base, "maps/api/$path/json", array_filter($query, static fn ($v) => $v !== null && $v !== ''));
        $status = $data['status'] ?? 'undefined';
        if ($status !== 'OK' && ($path === 'timezone' || $status !== 'ZERO_RESULTS')) {
            throw new RuntimeException("Google $service API error: $status — ".($data['error_message'] ?? 'Unknown error'));
        }

        return $data;
    }

    /** @param array<string,string> $query
     * @return list<array<string,mixed>> */
    private function results(array $query): array
    {
        $out = [];
        foreach ($this->request('geocode', 'Geocoding', $query)['results'] ?? [] as $r) {
            $names = [];
            foreach ($r['address_components'] as $part) {
                foreach ($part['types'] as $type) {
                    $names[$type] ??= $part;
                }
            }
            $components = [];
            foreach (['streetNumber' => 'street_number', 'street' => 'route', 'city' => isset($names['locality']) ? 'locality' : 'sublocality_level_1', 'state' => 'administrative_area_level_1', 'stateCode' => 'administrative_area_level_1', 'country' => 'country', 'countryCode' => 'country', 'postalCode' => 'postal_code', 'county' => 'administrative_area_level_2', 'neighborhood' => 'neighborhood'] as $field => $type) {
                $value = $names[$type][in_array($field, ['countryCode', 'stateCode'], true) ? 'short_name' : 'long_name'] ?? null;
                if ($value !== null) {
                    $components[$field] = $value;
                }
            }
            $geometry = $r['geometry'];
            $bounds = $geometry['bounds'] ?? $geometry['viewport'] ?? null;
            $row = ['lat' => $geometry['location']['lat'], 'lng' => $geometry['location']['lng'], 'formattedAddress' => $r['formatted_address'], 'components' => $components ?: new \stdClass, 'placeId' => $r['place_id']];
            if ($bounds) {
                foreach (['northeast', 'southwest'] as $corner) {
                    $row['bounds'][$corner] = ['lat' => $bounds[$corner]['lat'], 'lng' => $bounds[$corner]['lng']];
                }
            }
            $out[] = $row;
        }

        return $out;
    }

    /** @return list<array<string,mixed>> */
    public function geocode(string $address): array
    {
        return $this->results(compact('address'));
    }

    /** @return list<array<string,mixed>> */
    public function reverseGeocode(float $lat, float $lng): array
    {
        return $this->results(['latlng' => "$lat,$lng"]);
    }

    /** @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function autocomplete(string $query, ?array $options = null): array
    {
        $params = ['input' => $query];
        if (isset($options['location'])) {
            $params['location'] = $options['location']['lat'].','.$options['location']['lng'];
        }
        if (isset($options['radius'])) {
            $params['radius'] = $options['radius'];
        }
        if (! empty($options['countries'])) {
            $params['components'] = 'country:'.implode('|country:', $options['countries']);
        }
        if (! empty($options['language'])) {
            $params['language'] = $options['language'];
        }
        if (! empty($options['sessionToken'])) {
            $params['sessiontoken'] = $options['sessionToken'];
        }
        $rows = $this->request('place/autocomplete', 'Places Autocomplete', $params)['predictions'] ?? [];
        if (! empty($options['limit'])) {
            $rows = array_slice($rows, 0, $options['limit']);
        }
        $out = [];
        foreach ($rows as $p) {
            $out[] = ['placeId' => $p['place_id'], 'mainText' => $p['structured_formatting']['main_text'], 'secondaryText' => $p['structured_formatting']['secondary_text'], 'description' => $p['description']];
        }

        return $out;
    }

    /** @return array<string,mixed> */
    public function getTimezone(float $lat, float $lng): array
    {
        $data = $this->request('timezone', 'Timezone', ['location' => "$lat,$lng", 'timestamp' => time()]);
        $result = [];
        foreach (['timeZoneId', 'timeZoneName', 'rawOffset', 'dstOffset'] as $key) {
            if (array_key_exists($key, $data)) {
                $result[$key] = $data[$key];
            }
        }

        return $result;
    }
}
