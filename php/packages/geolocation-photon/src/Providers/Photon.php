<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\OsmClient;

final readonly class Photon extends OsmClient
{
    private function text(mixed $value): ?string
    {
        foreach ((array) $value as $item) {
            if (is_string($item) && $item !== '') {
                return $item;
            }
        }

        return null;
    }

    /** @param array<string,mixed> $params
     * @param list<string> $countries
     * @return list<array<string,mixed>> */
    private function load(string $path, array $params, array $countries = []): array
    {
        $base = rtrim($this->config['baseUrl'] ?? 'https://photon.komoot.io', '/');
        $language = $this->config['language'] ?? null;
        $query = array_replace($language ? ['lang' => $language] : [], $params);
        $features = $this->fetch($base, $path, $query)['features'] ?? [];
        $results = [];
        $codes = array_map('strtoupper', $countries);
        foreach ($features as $feature) {
            $coords = $feature['geometry']['coordinates'] ?? [];
            if (! is_numeric($coords[0] ?? null) || ! is_numeric($coords[1] ?? null)) {
                continue;
            }
            $lat = (float) $coords[1];
            $lng = (float) $coords[0];
            if (! is_finite($lat) || ! is_finite($lng)) {
                continue;
            }
            $p = $feature['properties'] ?? [];
            $components = [];
            foreach (['streetNumber' => 'housenumber', 'street' => 'street', 'city' => 'city', 'state' => 'state', 'country' => 'country', 'countryCode' => 'countrycode', 'postalCode' => 'postcode', 'county' => 'county', 'neighborhood' => 'district'] as $key => $field) {
                $value = $this->text($p[$field] ?? null);
                if ($value !== null) {
                    $components[$key] = $key === 'countryCode' ? strtoupper($value) : $value;
                }
            }
            if ($codes && ! in_array($components['countryCode'] ?? null, $codes, true)) {
                continue;
            }
            $line = implode(' ', array_filter([$components['streetNumber'] ?? null, $components['street'] ?? null], 'is_string'));
            $name = $this->text($p['name'] ?? null);
            $formattedAddress = implode(', ', array_filter([$name === $line ? null : $name, $line, $components['city'] ?? null, $components['state'] ?? null, $components['country'] ?? null], static fn ($s) => $s !== null && $s !== ''));
            $result = compact('lat', 'lng', 'formattedAddress', 'components');
            $type = $this->text($p['osm_type'] ?? null);
            if ($type && is_numeric($p['osm_id'] ?? null)) {
                $result['placeId'] = 'photon:'.strtolower($type).((float) $p['osm_id']);
            }
            $extent = $p['extent'] ?? [];
            if (is_array($extent) && count($extent) === 4 && array_all($extent, static fn (mixed $value) => is_numeric($value))) {
                [$west,$north,$east,$south] = array_map('floatval', $extent);
                $result['bounds'] = ['northeast' => ['lat' => $north, 'lng' => $east], 'southwest' => ['lat' => $south, 'lng' => $west]];
            }
            $results[] = $result;
        }

        return $results;
    }

    private function limit(): int
    {
        return max(1, min($this->config['limit'] ?? 10, 50));
    }

    /** @return list<array<string,mixed>> */
    public function geocode(string $address): array
    {
        return $this->load('api', ['q' => $address, 'limit' => $this->limit()], $this->config['countryCodes'] ?? []);
    }

    /** @return list<array<string,mixed>> */
    public function reverseGeocode(float $lat, float $lng): array
    {
        return $this->load('reverse', ['lat' => $lat, 'lon' => $lng, 'limit' => 1]);
    }

    /** @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function autocomplete(string $query, ?array $options = null): array
    {
        $params = ['q' => $query, 'limit' => min($options['limit'] ?? $this->limit(), 50)];
        if (! empty($options['language'])) {
            $params['lang'] = $options['language'];
        }
        if (isset($options['location'])) {
            $params += ['lat' => $options['location']['lat'], 'lon' => $options['location']['lng']];
            if (($options['radius'] ?? 0) > 0) {
                $params['zoom'] = max(1, min(round(log(40075016 / $options['radius'], 2)), 16));
            }
        }

        return array_map($this->suggest(...), $this->load('api', $params, $options['countries'] ?? $this->config['countryCodes'] ?? []));
    }
}
