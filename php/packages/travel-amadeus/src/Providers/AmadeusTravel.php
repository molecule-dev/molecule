<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Throwable;

final class AmadeusTravel
{
    public const MISSING_CREDENTIALS = 'MISSING_CREDENTIALS';

    public const TOKEN_MINT_FAILED = 'TOKEN_MINT_FAILED';

    public const UPSTREAM_ERROR = 'UPSTREAM_ERROR';

    private const DEFAULT_TEST_BASE_URL = 'https://test.api.amadeus.com';

    private const DEFAULT_PRODUCTION_BASE_URL = 'https://api.amadeus.com';

    private const DEFAULT_TOKEN_SKEW_SECONDS = 30;

    private const HOTEL_IDS_BATCH_SIZE = 20;

    private const DEFAULT_MAX_HOTELS = 20;

    private string $baseUrl;

    private int $skewSeconds;

    private ?string $accessToken = null;

    private int $tokenExpiresAtMs = 0;

    /**
     * @param  array{clientId?:string|null,clientSecret?:string|null,useProduction?:bool,baseUrl?:string|null,timeout?:int,tokenSkewSeconds?:int}  $config
     */
    public function __construct(
        private readonly array $config = [],
        private readonly ClientInterface $http = new Client,
    ) {
        $baseUrl = $config['baseUrl'] ?? null;
        if (is_string($baseUrl) && $baseUrl !== '') {
            $this->baseUrl = $baseUrl;
        } else {
            $useProd = ($config['useProduction'] ?? false) === true;
            $this->baseUrl = $useProd ? self::DEFAULT_PRODUCTION_BASE_URL : self::DEFAULT_TEST_BASE_URL;
        }
        $this->skewSeconds = $config['tokenSkewSeconds'] ?? self::DEFAULT_TOKEN_SKEW_SECONDS;
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array{flights:list<array<string,mixed>>,hotels:list<array<string,mixed>>,cars:list<array<string,mixed>>,activities:list<array<string,mixed>>}
     */
    public function searchTripOptions(array $options): array
    {
        $travelersInput = is_array($options['travelers'] ?? null) ? $options['travelers'] : [];
        $travelers = [
            'adults' => is_numeric($travelersInput['adults'] ?? null) ? (int) $travelersInput['adults'] : 1,
            'children' => is_numeric($travelersInput['children'] ?? null) ? (int) $travelersInput['children'] : 0,
            'infants' => is_numeric($travelersInput['infants'] ?? null) ? (int) $travelersInput['infants'] : 0,
        ];
        $includeFlights = array_key_exists('includeFlights', $options) ? (bool) $options['includeFlights'] : true;
        $includeHotels = array_key_exists('includeHotels', $options) ? (bool) $options['includeHotels'] : true;
        $includeActivities = array_key_exists('includeActivities', $options) ? (bool) $options['includeActivities'] : false;

        $token = $this->getToken();
        $flights = $includeFlights ? $this->fetchFlights($options, $travelers, $token) : [];
        $hotels = $includeHotels ? $this->fetchHotels($options, $travelers, $token) : [];
        $maxPerCategory = is_numeric($options['maxResultsPerCategory'] ?? null) ? (int) $options['maxResultsPerCategory'] : null;
        $destination = is_string($options['destination'] ?? null) ? $options['destination'] : '';
        $activities = $includeActivities ? $this->fetchActivitiesForDestination($destination, $maxPerCategory, $token) : [];

        return [
            'flights' => $flights,
            'hotels' => $hotels,
            'cars' => [],
            'activities' => $activities,
        ];
    }

    /**
     * @param  array<string,mixed>  $options
     * @return list<array<string,mixed>>
     */
    public function searchActivities(array $options): array
    {
        $token = $this->getToken();
        $maxResults = is_numeric($options['maxResults'] ?? null) ? (int) $options['maxResults'] : null;
        $destination = $options['destination'] ?? '';
        if (is_string($destination)) {
            return $this->fetchActivitiesForDestination($destination, $maxResults, $token);
        }
        if (is_array($destination)) {
            $lat = is_numeric($destination['lat'] ?? null) ? (float) $destination['lat'] : 0.0;
            $lon = is_numeric($destination['lon'] ?? null) ? (float) $destination['lon'] : 0.0;

            return $this->fetchActivitiesAtPoint($lat, $lon, $maxResults, $token);
        }

        return [];
    }

    /**
     * @param  array<string,mixed>  $options
     * @return list<array<string,mixed>>
     */
    public function searchCars(array $options): array
    {
        return [];
    }

    /** @return array{clientId:string,clientSecret:string} */
    private function requireCredentials(): array
    {
        $clientId = $this->config['clientId'] ?? ($_ENV['AMADEUS_CLIENT_ID'] ?? getenv('AMADEUS_CLIENT_ID'));
        $clientSecret = $this->config['clientSecret'] ?? ($_ENV['AMADEUS_CLIENT_SECRET'] ?? getenv('AMADEUS_CLIENT_SECRET'));
        if (! is_string($clientId) || $clientId === '' || ! is_string($clientSecret) || $clientSecret === '') {
            throw new AmadeusTravelError(
                self::MISSING_CREDENTIALS,
                'Amadeus travel provider is missing client credentials. Set AMADEUS_CLIENT_ID and AMADEUS_CLIENT_SECRET, or pass clientId/clientSecret to createProvider().',
            );
        }

        return ['clientId' => $clientId, 'clientSecret' => $clientSecret];
    }

    private function getToken(): string
    {
        $now = (int) floor(microtime(true) * 1000);
        if ($this->accessToken !== null && $this->tokenExpiresAtMs > $now) {
            return $this->accessToken;
        }
        $creds = $this->requireCredentials();
        $response = $this->http->request('POST', $this->baseUrl.'/v1/security/oauth2/token', [
            'http_errors' => false,
            'headers' => [
                'Content-Type' => 'application/x-www-form-urlencoded',
                'Accept' => 'application/json',
            ],
            'body' => http_build_query([
                'grant_type' => 'client_credentials',
                'client_id' => $creds['clientId'],
                'client_secret' => $creds['clientSecret'],
            ]),
        ]);
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new AmadeusTravelError(self::TOKEN_MINT_FAILED, "Amadeus token mint failed with status {$status}", $status);
        }
        $parsed = json_decode((string) $response->getBody(), true, 512, JSON_THROW_ON_ERROR);
        if (is_array($parsed) && is_array($parsed['errors'] ?? null) && $parsed['errors'] !== []) {
            $first = is_array($parsed['errors'][0] ?? null) ? $parsed['errors'][0] : [];
            $detail = is_string($first['detail'] ?? null) ? $first['detail'] : (is_string($first['title'] ?? null) ? $first['title'] : 'Token mint rejected');
            throw new AmadeusTravelError(self::TOKEN_MINT_FAILED, "Amadeus token mint failed: {$detail}", null);
        }
        $token = is_array($parsed) && is_string($parsed['access_token'] ?? null) ? $parsed['access_token'] : '';
        if ($token === '') {
            throw new AmadeusTravelError(self::TOKEN_MINT_FAILED, 'Amadeus token mint returned no access_token', null);
        }
        $expiresIn = is_numeric($parsed['expires_in'] ?? null) ? (int) $parsed['expires_in'] : 0;
        $this->accessToken = $token;
        $this->tokenExpiresAtMs = $now + ($expiresIn - $this->skewSeconds) * 1000;

        return $this->accessToken;
    }

    /**
     * @param  array<string,string>  $params
     * @return array<string,mixed>
     */
    private function fetchAmadeus(string $path, array $params, string $token): array
    {
        $query = http_build_query($params);
        $url = $query !== '' ? $this->baseUrl.$path.'?'.$query : $this->baseUrl.$path;
        $response = $this->http->request('GET', $url, [
            'http_errors' => false,
            'headers' => [
                'Authorization' => 'Bearer '.$token,
                'Accept' => 'application/json',
            ],
        ]);
        $status = $response->getStatusCode();
        $raw = (string) $response->getBody();
        if ($status < 200 || $status >= 300) {
            $detail = null;
            try {
                $body = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
                if (is_array($body) && is_array($body['errors'][0] ?? null)) {
                    $first = $body['errors'][0];
                    $detail = is_string($first['detail'] ?? null) ? $first['detail'] : (is_string($first['title'] ?? null) ? $first['title'] : null);
                }
            } catch (Throwable) {
                // Ignore JSON parse errors on error body.
            }
            $message = $detail !== null ? "Amadeus API request failed with status {$status}: {$detail}" : "Amadeus API request failed with status {$status}";
            throw new AmadeusTravelError(self::UPSTREAM_ERROR, $message, $status);
        }
        $parsed = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
        if (! is_array($parsed)) {
            return [];
        }
        if (is_array($parsed['errors'] ?? null) && $parsed['errors'] !== []) {
            $first = is_array($parsed['errors'][0] ?? null) ? $parsed['errors'][0] : [];
            $detail = is_string($first['detail'] ?? null) ? $first['detail'] : (is_string($first['title'] ?? null) ? $first['title'] : 'Unknown Amadeus error');
            $errStatus = is_int($first['status'] ?? null) ? $first['status'] : 502;
            throw new AmadeusTravelError(self::UPSTREAM_ERROR, "Amadeus API request failed with status {$errStatus}: {$detail}", $errStatus);
        }

        return $parsed;
    }

    /**
     * @param  array<string,mixed>  $options
     * @param  array{adults:int,children:int,infants:int}  $travelers
     * @return list<array<string,mixed>>
     */
    private function fetchFlights(array $options, array $travelers, string $token): array
    {
        $params = [
            'originLocationCode' => is_string($options['origin'] ?? null) ? $options['origin'] : '',
            'destinationLocationCode' => is_string($options['destination'] ?? null) ? $options['destination'] : '',
            'departureDate' => is_string($options['departureDate'] ?? null) ? $options['departureDate'] : '',
            'adults' => (string) $travelers['adults'],
        ];
        if (is_string($options['returnDate'] ?? null) && $options['returnDate'] !== '') {
            $params['returnDate'] = $options['returnDate'];
        }
        if ($travelers['children'] > 0) {
            $params['children'] = (string) $travelers['children'];
        }
        if ($travelers['infants'] > 0) {
            $params['infants'] = (string) $travelers['infants'];
        }
        if (is_numeric($options['maxResultsPerCategory'] ?? null) && (int) $options['maxResultsPerCategory'] > 0) {
            $params['max'] = (string) (int) $options['maxResultsPerCategory'];
        }
        $body = $this->fetchAmadeus('/v2/shopping/flight-offers', $params, $token);
        $out = [];
        foreach (is_array($body['data'] ?? null) ? $body['data'] : [] as $raw) {
            if (is_array($raw)) {
                $out[] = $this->mapFlightOffer($raw);
            }
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $options
     * @param  array{adults:int,children:int,infants:int}  $travelers
     * @return list<array<string,mixed>>
     */
    private function fetchHotels(array $options, array $travelers, string $token): array
    {
        $returnDate = is_string($options['returnDate'] ?? null) ? $options['returnDate'] : '';
        if ($returnDate === '') {
            return [];
        }
        $maxHotels = is_numeric($options['maxResultsPerCategory'] ?? null) && (int) $options['maxResultsPerCategory'] > 0
            ? (int) $options['maxResultsPerCategory']
            : self::DEFAULT_MAX_HOTELS;

        $locations = $this->fetchAmadeus('/v1/reference-data/locations/hotels/by-city', [
            'cityCode' => is_string($options['destination'] ?? null) ? $options['destination'] : '',
        ], $token);
        $hotelIds = [];
        foreach (is_array($locations['data'] ?? null) ? $locations['data'] : [] as $row) {
            if (is_array($row) && is_string($row['hotelId'] ?? null) && $row['hotelId'] !== '') {
                $hotelIds[] = $row['hotelId'];
                if (count($hotelIds) >= $maxHotels) {
                    break;
                }
            }
        }
        if ($hotelIds === []) {
            return [];
        }

        $out = [];
        foreach (array_chunk($hotelIds, self::HOTEL_IDS_BATCH_SIZE) as $batch) {
            try {
                $body = $this->fetchAmadeus('/v3/shopping/hotel-offers', [
                    'hotelIds' => implode(',', $batch),
                    'checkInDate' => is_string($options['departureDate'] ?? null) ? $options['departureDate'] : '',
                    'checkOutDate' => $returnDate,
                    'adults' => (string) $travelers['adults'],
                ], $token);
                foreach (is_array($body['data'] ?? null) ? $body['data'] : [] as $hit) {
                    if (! is_array($hit)) {
                        continue;
                    }
                    foreach (is_array($hit['offers'] ?? null) ? $hit['offers'] : [] as $raw) {
                        if (is_array($raw)) {
                            $mapped = $this->mapHotelOffer($hit, $raw);
                            if ($mapped !== null) {
                                $out[] = $mapped;
                            }
                        }
                    }
                }
            } catch (Throwable) {
                // Swallow per-batch failures.
            }
            if (count($out) >= $maxHotels) {
                break;
            }
        }

        return array_slice($out, 0, $maxHotels);
    }

    /** @return list<array<string,mixed>> */
    private function fetchActivitiesAtPoint(float $lat, float $lon, ?int $maxResults, string $token): array
    {
        $body = $this->fetchAmadeus('/v1/shopping/activities', [
            'latitude' => (string) $lat,
            'longitude' => (string) $lon,
        ], $token);
        $mapped = [];
        foreach (is_array($body['data'] ?? null) ? $body['data'] : [] as $row) {
            if (! is_array($row)) {
                continue;
            }
            $offer = $this->mapActivity($row);
            if ($offer !== null) {
                $mapped[] = $offer;
            }
            if ($maxResults !== null && $maxResults > 0 && count($mapped) >= $maxResults) {
                break;
            }
        }

        return $mapped;
    }

    /** @return list<array<string,mixed>> */
    private function fetchActivitiesForDestination(string $destination, ?int $maxResults, string $token): array
    {
        $body = $this->fetchAmadeus('/v1/reference-data/locations/cities', [
            'keyword' => $destination,
            'max' => '1',
        ], $token);
        foreach (is_array($body['data'] ?? null) ? $body['data'] : [] as $row) {
            if (
                is_array($row)
                && is_array($row['geoCode'] ?? null)
                && (is_int($row['geoCode']['latitude'] ?? null) || is_float($row['geoCode']['latitude'] ?? null))
                && (is_int($row['geoCode']['longitude'] ?? null) || is_float($row['geoCode']['longitude'] ?? null))
            ) {
                return $this->fetchActivitiesAtPoint((float) $row['geoCode']['latitude'], (float) $row['geoCode']['longitude'], $maxResults, $token);
            }
        }

        return [];
    }

    /** @param list<mixed> $itineraries */
    private static function sumItineraryDurations(array $itineraries): string
    {
        $totalMinutes = 0;
        foreach ($itineraries as $it) {
            if (! is_array($it) || ! is_string($it['duration'] ?? null)) {
                continue;
            }
            if (preg_match('/^PT(?:(\d+)H)?(?:(\d+)M)?$/u', $it['duration'], $m) !== 1) {
                continue;
            }
            $hours = isset($m[1]) && $m[1] !== '' ? (int) $m[1] : 0;
            $minutes = isset($m[2]) ? (int) $m[2] : 0;
            $totalMinutes += $hours * 60 + $minutes;
        }
        if ($totalMinutes === 0) {
            return 'PT0M';
        }
        $hh = intdiv($totalMinutes, 60);
        $mm = $totalMinutes % 60;
        if ($hh === 0) {
            return "PT{$mm}M";
        }
        if ($mm === 0) {
            return "PT{$hh}H";
        }

        return "PT{$hh}H{$mm}M";
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return array<string,mixed>
     */
    private function mapFlightOffer(array $raw): array
    {
        $itineraries = is_array($raw['itineraries'] ?? null) ? array_values($raw['itineraries']) : [];
        $segments = [];
        foreach ($itineraries as $it) {
            if (! is_array($it) || ! is_array($it['segments'] ?? null)) {
                continue;
            }
            foreach ($it['segments'] as $seg) {
                if (! is_array($seg)) {
                    continue;
                }
                $dep = is_array($seg['departure'] ?? null) ? $seg['departure'] : [];
                $arr = is_array($seg['arrival'] ?? null) ? $seg['arrival'] : [];
                $segments[] = [
                    'departure' => [
                        'airport' => is_string($dep['iataCode'] ?? null) ? $dep['iataCode'] : '',
                        'at' => is_string($dep['at'] ?? null) ? $dep['at'] : '',
                        'terminal' => is_string($dep['terminal'] ?? null) ? $dep['terminal'] : null,
                    ],
                    'arrival' => [
                        'airport' => is_string($arr['iataCode'] ?? null) ? $arr['iataCode'] : '',
                        'at' => is_string($arr['at'] ?? null) ? $arr['at'] : '',
                        'terminal' => is_string($arr['terminal'] ?? null) ? $arr['terminal'] : null,
                    ],
                    'carrier' => is_string($seg['carrierCode'] ?? null) ? $seg['carrierCode'] : '',
                    'flightNumber' => is_string($seg['number'] ?? null) ? $seg['number'] : '',
                    'duration' => is_string($seg['duration'] ?? null) ? $seg['duration'] : null,
                ];
            }
        }
        $price = is_array($raw['price'] ?? null) ? $raw['price'] : [];
        $totalRaw = $price['grandTotal'] ?? ($price['total'] ?? '0');

        return [
            'id' => is_string($raw['id'] ?? null) ? $raw['id'] : '',
            'price' => [
                'total' => is_numeric($totalRaw) ? (float) $totalRaw : 0.0,
                'currency' => is_string($price['currency'] ?? null) ? $price['currency'] : '',
            ],
            'segments' => $segments,
            'duration' => self::sumItineraryDurations($itineraries),
        ];
    }

    /**
     * @param  array<string,mixed>  $hit
     * @param  array<string,mixed>  $raw
     * @return array<string,mixed>|null
     */
    private function mapHotelOffer(array $hit, array $raw): ?array
    {
        if (
            ! is_string($raw['id'] ?? null) || $raw['id'] === ''
            || ! is_string($raw['checkInDate'] ?? null)
            || ! is_string($raw['checkOutDate'] ?? null)
            || ! is_array($raw['price'] ?? null)
            || ! is_string($raw['price']['total'] ?? null)
            || ! is_string($raw['price']['currency'] ?? null)
        ) {
            return null;
        }
        if (! is_numeric($raw['price']['total'])) {
            return null;
        }
        $total = (float) $raw['price']['total'];
        if (! is_finite($total)) {
            return null;
        }
        $hotel = is_array($hit['hotel'] ?? null) ? $hit['hotel'] : [];
        $hotelId = $hotel['hotelId'] ?? null;
        $name = $hotel['name'] ?? null;
        if (! is_string($hotelId) || $hotelId === '' || ! is_string($name)) {
            return null;
        }
        $offer = [
            'id' => $raw['id'],
            'hotelId' => $hotelId,
            'name' => $name,
            'price' => ['total' => $total, 'currency' => $raw['price']['currency']],
            'checkInDate' => $raw['checkInDate'],
            'checkOutDate' => $raw['checkOutDate'],
        ];
        $ratingVal = $hotel['rating'] ?? null;
        if ($ratingVal !== null && $ratingVal !== '' && $ratingVal !== 'None' && is_numeric($ratingVal)) {
            $r = (float) $ratingVal;
            if (is_finite($r)) {
                $offer['rating'] = floor($r) === $r ? (int) $r : $r;
            }
        }
        $description = is_array($raw['room'] ?? null) && is_array($raw['room']['description'] ?? null)
            ? ($raw['room']['description']['text'] ?? null)
            : null;
        if (is_string($description) && $description !== '') {
            $offer['roomDescription'] = $description;
        }
        if (is_array($raw['policies'] ?? null) && is_array($raw['policies']['cancellations'] ?? null)) {
            $policies = $raw['policies']['cancellations'];
            if ($policies === []) {
                $offer['refundable'] = true;
            } else {
                $allZero = true;
                $anyPositive = false;
                foreach ($policies as $p) {
                    $nights = is_array($p) && is_numeric($p['numberOfNights'] ?? null) ? (float) $p['numberOfNights'] : 0.0;
                    if ($nights !== 0.0) {
                        $allZero = false;
                    }
                    if ($nights > 0.0) {
                        $anyPositive = true;
                    }
                }
                if ($allZero) {
                    $offer['refundable'] = true;
                } elseif ($anyPositive) {
                    $offer['refundable'] = false;
                }
            }
        }

        return $offer;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return array<string,mixed>|null
     */
    private function mapActivity(array $raw): ?array
    {
        if (! is_string($raw['id'] ?? null) || $raw['id'] === '' || ! is_string($raw['name'] ?? null) || $raw['name'] === '') {
            return null;
        }
        if (! is_array($raw['price'] ?? null) || ! is_string($raw['price']['amount'] ?? null) || ! is_string($raw['price']['currencyCode'] ?? null)) {
            return null;
        }
        if (! is_numeric($raw['price']['amount'])) {
            return null;
        }
        $total = (float) $raw['price']['amount'];
        if (! is_finite($total)) {
            return null;
        }
        $out = [
            'id' => $raw['id'],
            'name' => $raw['name'],
            'price' => ['total' => $total, 'currency' => $raw['price']['currencyCode']],
        ];
        $description = is_string($raw['shortDescription'] ?? null) ? $raw['shortDescription'] : (is_string($raw['description'] ?? null) ? $raw['description'] : null);
        if ($description !== null && $description !== '') {
            $out['description'] = $description;
        }
        if (
            is_array($raw['geoCode'] ?? null)
            && (is_int($raw['geoCode']['latitude'] ?? null) || is_float($raw['geoCode']['latitude'] ?? null))
            && (is_int($raw['geoCode']['longitude'] ?? null) || is_float($raw['geoCode']['longitude'] ?? null))
        ) {
            $out['location'] = [
                'lat' => $raw['geoCode']['latitude'],
                'lon' => $raw['geoCode']['longitude'],
            ];
        }
        if (is_array($raw['pictures'] ?? null) && is_string($raw['pictures'][0] ?? null) && $raw['pictures'][0] !== '') {
            $out['pictureUrl'] = $raw['pictures'][0];
        }
        if (is_string($raw['bookingLink'] ?? null) && $raw['bookingLink'] !== '') {
            $out['bookingUrl'] = $raw['bookingLink'];
        }
        if (is_string($raw['minimumDuration'] ?? null) && $raw['minimumDuration'] !== '') {
            $out['minimumDuration'] = $raw['minimumDuration'];
        }

        return $out;
    }
}
