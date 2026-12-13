<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OsmClient;

final readonly class Nominatim extends OsmClient
{
    /** @param array<string,mixed> $input
     * @return array<string,mixed> */
    private function map(array $input): array
    {
        $a = $input['address'] ?? [];
        $components = array_filter(['streetNumber' => $a['house_number'] ?? null, 'street' => $a['road'] ?? null, 'city' => $a['city'] ?? $a['town'] ?? $a['village'] ?? $a['municipality'] ?? null, 'state' => $a['state'] ?? null, 'stateCode' => explode('-', $a['ISO3166-2-lvl4'] ?? '')[1] ?? null, 'country' => $a['country'] ?? null, 'countryCode' => isset($a['country_code']) ? strtoupper($a['country_code']) : null, 'postalCode' => $a['postcode'] ?? null, 'county' => $a['county'] ?? null, 'neighborhood' => $a['neighbourhood'] ?? $a['suburb'] ?? null], static fn ($v) => $v !== null);
        $result = ['lat' => (float) $input['lat'], 'lng' => (float) $input['lon'], 'formattedAddress' => $input['display_name'], 'components' => $components, 'placeId' => (string) $input['place_id']];
        if (isset($input['boundingbox'])) {
            [$south,$north,$west,$east] = array_map('floatval', $input['boundingbox']);
            $result['bounds'] = ['northeast' => ['lat' => $north, 'lng' => $east], 'southwest' => ['lat' => $south, 'lng' => $west]];
        }

        return $result;
    }

    /** @param array<string,mixed> $query
     * @return array<mixed> */
    private function load(string $path, array $query): array
    {
        $params = ['format' => 'jsonv2', 'addressdetails' => 1];
        if (! empty($this->config['language'])) {
            $params['accept-language'] = $this->config['language'];
        }
        if (! empty($this->config['email'])) {
            $params['email'] = $this->config['email'];
        }

        return $this->fetch($this->config['baseUrl'] ?? 'https://nominatim.openstreetmap.org', $path, array_replace($params, $query), ['User-Agent' => $this->config['userAgent'] ?? 'molecule-app']);
    }

    /** @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    private function search(string $q, ?array $options): array
    {
        $limit = $this->config['limit'] ?? 10;
        $params = ['q' => $q, 'limit' => $options === null ? $limit : ($options['limit'] ?? min($limit, 10))];
        if (! empty($options['language'])) {
            $params['accept-language'] = $options['language'];
        }
        $codes = ! empty($options['countries']) ? $options['countries'] : ($this->config['countryCodes'] ?? []);
        if ($codes) {
            $params['countrycodes'] = strtolower(implode(',', $codes));
        }
        if (isset($options['location'])) {
            ['lat' => $lat,'lng' => $lng] = $options['location'];
            $radius = $options['radius'] ?? 50000;
            $dy = $radius / 111320;
            $dx = $radius / (111320 * cos(deg2rad($lat)));
            $params['viewbox'] = implode(',', array_map(static fn (float $v) => json_encode($v, JSON_THROW_ON_ERROR), [$lng - $dx, $lat - $dy, $lng + $dx, $lat + $dy]));
            $params['bounded'] = 0;
        }
        $result = [];
        foreach ($this->load('search', $params) as $row) {
            $mapped = $this->map($row);
            $result[] = $options === null ? $mapped : $this->suggest($mapped, $row['name'] ?? null);
        }

        return $result;
    }

    /** @return list<array<string,mixed>> */
    public function geocode(string $address): array
    {
        return $this->search($address, null);
    }

    /** @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function autocomplete(string $query, ?array $options = null): array
    {
        return $this->search($query, $options ?? []);
    }

    /** @return list<array<string,mixed>> */
    public function reverseGeocode(float $lat, float $lng): array
    {
        $result = $this->load('reverse', ['lat' => $lat, 'lon' => $lng]);

        return isset($result['error']) ? [] : [$this->map($result)];
    }
}
