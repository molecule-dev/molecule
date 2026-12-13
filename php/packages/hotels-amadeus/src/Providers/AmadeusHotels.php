<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Throwable;

final class AmadeusHotels
{
    public const MISSING_CREDENTIALS = 'MISSING_CREDENTIALS';

    public const TOKEN_MINT_FAILED = 'TOKEN_MINT_FAILED';

    public const UPSTREAM_ERROR = 'UPSTREAM_ERROR';

    public const BOOKING_NOT_SUPPORTED = 'BOOKING_NOT_SUPPORTED';

    private const DEFAULT_TEST_BASE_URL = 'https://test.api.amadeus.com';

    private const DEFAULT_PRODUCTION_BASE_URL = 'https://api.amadeus.com';

    private const DEFAULT_TOKEN_SKEW_SECONDS = 30;

    private const HOTEL_IDS_BATCH_SIZE = 20;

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

    public static function sanitizeErrorMessage(string $message): string
    {
        return $message;
    }

    /**
     * @param  array<string,mixed>  $criteria
     * @return list<array<string,mixed>>
     */
    public function searchHotels(array $criteria): array
    {
        $checkIn = $criteria['checkInDate'] ?? null;
        $checkOut = $criteria['checkOutDate'] ?? null;
        if (! self::isIsoDate($checkIn) || ! self::isIsoDate($checkOut)) {
            throw new AmadeusHotelsError(self::UPSTREAM_ERROR, 'checkInDate and checkOutDate must be ISO YYYY-MM-DD strings');
        }
        $location = is_array($criteria['location'] ?? null) ? $criteria['location'] : null;
        $cityCode = is_string($criteria['cityCode'] ?? null) && $criteria['cityCode'] !== '' ? $criteria['cityCode'] : null;
        if ($cityCode === null && $location === null) {
            throw new AmadeusHotelsError(self::UPSTREAM_ERROR, 'searchHotels requires either cityCode or location');
        }

        $token = $this->getToken();
        $locParams = [];
        if ($location !== null) {
            $locPath = '/v1/reference-data/locations/hotels/by-geocode';
            $locParams['latitude'] = (string) (is_numeric($location['lat'] ?? null) ? $location['lat'] : 0);
            $locParams['longitude'] = (string) (is_numeric($location['lon'] ?? null) ? $location['lon'] : 0);
            if (is_int($location['radius'] ?? null) || is_float($location['radius'] ?? null)) {
                $locParams['radius'] = (string) $location['radius'];
            }
        } else {
            $locPath = '/v1/reference-data/locations/hotels/by-city';
            $locParams['cityCode'] = (string) $cityCode;
        }
        if (is_array($criteria['ratings'] ?? null) && $criteria['ratings'] !== []) {
            $locParams['ratings'] = implode(',', array_map(static fn (mixed $v): string => is_scalar($v) ? (string) $v : '', $criteria['ratings']));
        }

        $locations = $this->fetchAmadeus($locPath, $locParams, $token);
        $baseHits = [];
        $idToIndex = [];
        foreach (is_array($locations['data'] ?? null) ? $locations['data'] : [] as $row) {
            if (! is_array($row)) {
                continue;
            }
            $mapped = $this->mapLocationRow($row);
            if ($mapped !== null) {
                $idToIndex[(string) $mapped['hotelId']] = count($baseHits);
                $baseHits[] = $mapped;
            }
        }

        if ($baseHits === []) {
            return [];
        }

        $allIds = array_map(static fn (array $h): string => (string) $h['hotelId'], $baseHits);
        $adults = is_numeric($criteria['adults'] ?? null) ? (int) $criteria['adults'] : 1;
        $rooms = is_numeric($criteria['rooms'] ?? null) ? (int) $criteria['rooms'] : 1;

        foreach (array_chunk($allIds, self::HOTEL_IDS_BATCH_SIZE) as $batch) {
            $params = [
                'hotelIds' => implode(',', $batch),
                'checkInDate' => $checkIn,
                'checkOutDate' => $checkOut,
                'adults' => (string) $adults,
                'roomQuantity' => (string) $rooms,
            ];
            try {
                $offers = $this->fetchAmadeus('/v3/shopping/hotel-offers', $params, $token);
                foreach (is_array($offers['data'] ?? null) ? $offers['data'] : [] as $hit) {
                    if (! is_array($hit) || ! is_array($hit['hotel'] ?? null)) {
                        continue;
                    }
                    $id = $hit['hotel']['hotelId'] ?? null;
                    if (! is_string($id) || ! isset($idToIndex[$id])) {
                        continue;
                    }
                    $mappedOffers = [];
                    foreach (is_array($hit['offers'] ?? null) ? $hit['offers'] : [] as $rawOffer) {
                        if (is_array($rawOffer)) {
                            $m = $this->mapOffer($id, $rawOffer);
                            if ($m !== null) {
                                $mappedOffers[] = $m;
                            }
                        }
                    }
                    usort($mappedOffers, static fn (array $a, array $b): int => $a['price']['total'] <=> $b['price']['total']);
                    if ($mappedOffers !== []) {
                        $baseHits[$idToIndex[$id]]['fromPrice'] = [
                            'total' => $mappedOffers[0]['price']['total'],
                            'currency' => $mappedOffers[0]['price']['currency'],
                        ];
                    }
                }
            } catch (Throwable) {
                // Non-fatal enrichment failure.
            }
        }

        return $baseHits;
    }

    /**
     * @param  array<string,mixed>  $criteria
     * @return list<array<string,mixed>>
     */
    public function getHotelOffers(string $hotelId, array $criteria): array
    {
        $checkIn = $criteria['checkInDate'] ?? null;
        $checkOut = $criteria['checkOutDate'] ?? null;
        if (! self::isIsoDate($checkIn) || ! self::isIsoDate($checkOut)) {
            throw new AmadeusHotelsError(self::UPSTREAM_ERROR, 'checkInDate and checkOutDate must be ISO YYYY-MM-DD strings');
        }
        $token = $this->getToken();
        $params = [
            'hotelIds' => $hotelId,
            'checkInDate' => $checkIn,
            'checkOutDate' => $checkOut,
            'adults' => (string) (is_numeric($criteria['adults'] ?? null) ? (int) $criteria['adults'] : 1),
        ];
        $body = $this->fetchAmadeus('/v3/shopping/hotel-offers', $params, $token);
        $out = [];
        foreach (is_array($body['data'] ?? null) ? $body['data'] : [] as $hit) {
            if (! is_array($hit)) {
                continue;
            }
            $id = is_array($hit['hotel'] ?? null) && is_string($hit['hotel']['hotelId'] ?? null) ? $hit['hotel']['hotelId'] : $hotelId;
            foreach (is_array($hit['offers'] ?? null) ? $hit['offers'] : [] as $rawOffer) {
                if (is_array($rawOffer)) {
                    $offer = $this->mapOffer($id, $rawOffer);
                    if ($offer !== null) {
                        $out[] = $offer;
                    }
                }
            }
        }

        return $out;
    }

    /** @param array<string,mixed> $guestInfo */
    public function bookHotel(string $offerId, array $guestInfo): never
    {
        throw new AmadeusHotelsError(
            self::BOOKING_NOT_SUPPORTED,
            'Amadeus hotels bond does not support direct booking. Use the provider-hosted checkout flow.',
        );
    }

    /** @return array{clientId:string,clientSecret:string} */
    private function requireCredentials(): array
    {
        $clientId = $this->config['clientId'] ?? ($_ENV['AMADEUS_CLIENT_ID'] ?? getenv('AMADEUS_CLIENT_ID'));
        $clientSecret = $this->config['clientSecret'] ?? ($_ENV['AMADEUS_CLIENT_SECRET'] ?? getenv('AMADEUS_CLIENT_SECRET'));
        if (! is_string($clientId) || $clientId === '' || ! is_string($clientSecret) || $clientSecret === '') {
            throw new AmadeusHotelsError(
                self::MISSING_CREDENTIALS,
                'Amadeus credentials not configured. Set AMADEUS_CLIENT_ID and AMADEUS_CLIENT_SECRET, or pass clientId/clientSecret to createProvider().',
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
            throw new AmadeusHotelsError(self::TOKEN_MINT_FAILED, "Amadeus token mint failed with status {$status}");
        }
        $parsed = json_decode((string) $response->getBody(), true, 512, JSON_THROW_ON_ERROR);
        if (is_array($parsed) && is_array($parsed['errors'] ?? null) && $parsed['errors'] !== []) {
            $first = is_array($parsed['errors'][0] ?? null) ? $parsed['errors'][0] : [];
            $detail = is_string($first['detail'] ?? null) ? $first['detail'] : (is_string($first['title'] ?? null) ? $first['title'] : 'Token mint rejected');
            throw new AmadeusHotelsError(self::TOKEN_MINT_FAILED, 'Amadeus token mint failed: '.self::sanitizeErrorMessage($detail));
        }
        $token = is_array($parsed) && is_string($parsed['access_token'] ?? null) ? $parsed['access_token'] : '';
        if ($token === '') {
            throw new AmadeusHotelsError(self::TOKEN_MINT_FAILED, 'Amadeus token mint returned no access_token');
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
        $url = $this->baseUrl.$path.'?'.http_build_query($params);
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
                // Best-effort error detail.
            }
            $suffix = $detail !== null ? ': '.self::sanitizeErrorMessage($detail) : '';
            throw new AmadeusHotelsError(self::UPSTREAM_ERROR, "Amadeus request to {$path} failed with status {$status}{$suffix}");
        }
        $parsed = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
        if (! is_array($parsed)) {
            return [];
        }
        if (is_array($parsed['errors'] ?? null) && $parsed['errors'] !== []) {
            $first = is_array($parsed['errors'][0] ?? null) ? $parsed['errors'][0] : [];
            $detail = is_string($first['detail'] ?? null) ? $first['detail'] : (is_string($first['title'] ?? null) ? $first['title'] : 'Unknown Amadeus error');
            throw new AmadeusHotelsError(self::UPSTREAM_ERROR, 'Amadeus rejected the request: '.self::sanitizeErrorMessage($detail));
        }

        return $parsed;
    }

    private static function isIsoDate(mixed $value): bool
    {
        return is_string($value) && preg_match('/^\d{4}-\d{2}-\d{2}$/u', $value) === 1;
    }

    private static function parseOptionalNumber(mixed $value): int|float|null
    {
        if ($value === null || $value === '' || $value === 'None') {
            return null;
        }
        if (is_int($value) || is_float($value)) {
            return is_finite((float) $value) ? $value : null;
        }
        if (is_string($value) && is_numeric($value)) {
            $n = (float) $value;

            return is_finite($n) ? (floor($n) === $n ? (int) $n : $n) : null;
        }

        return null;
    }

    /**
     * @param  array<string,mixed>|null  $raw
     * @return array<string,string>|null
     */
    private static function mapAddress(?array $raw): ?array
    {
        if ($raw === null) {
            return null;
        }
        $out = [];
        if (is_string($raw['countryCode'] ?? null) && $raw['countryCode'] !== '') {
            $out['countryCode'] = $raw['countryCode'];
        }
        if (is_string($raw['cityName'] ?? null) && $raw['cityName'] !== '') {
            $out['cityName'] = $raw['cityName'];
        }
        if (is_array($raw['lines'] ?? null) && $raw['lines'] !== []) {
            $parts = array_values(array_filter($raw['lines'], static fn (mixed $l): bool => is_string($l) && $l !== ''));
            if ($parts !== []) {
                $out['line'] = implode(', ', $parts);
            }
        }
        if (is_string($raw['postalCode'] ?? null) && $raw['postalCode'] !== '') {
            $out['postalCode'] = $raw['postalCode'];
        }

        return $out === [] ? null : $out;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>|null
     */
    private function mapLocationRow(array $row): ?array
    {
        if (! is_string($row['hotelId'] ?? null) || $row['hotelId'] === '') {
            return null;
        }
        $hit = [
            'hotelId' => $row['hotelId'],
            'name' => is_string($row['name'] ?? null) ? $row['name'] : $row['hotelId'],
        ];
        if (is_string($row['iataCode'] ?? null) && $row['iataCode'] !== '') {
            $hit['cityCode'] = $row['iataCode'];
        }
        $rating = self::parseOptionalNumber($row['rating'] ?? null);
        if ($rating !== null) {
            $hit['rating'] = $rating;
        }
        if (is_array($row['geoCode'] ?? null)) {
            if (is_int($row['geoCode']['latitude'] ?? null) || is_float($row['geoCode']['latitude'] ?? null)) {
                $hit['latitude'] = $row['geoCode']['latitude'];
            }
            if (is_int($row['geoCode']['longitude'] ?? null) || is_float($row['geoCode']['longitude'] ?? null)) {
                $hit['longitude'] = $row['geoCode']['longitude'];
            }
        }
        $address = self::mapAddress(is_array($row['address'] ?? null) ? $row['address'] : null);
        if ($address !== null) {
            $hit['address'] = $address;
        }
        if (is_array($row['distance'] ?? null) && (is_int($row['distance']['value'] ?? null) || is_float($row['distance']['value'] ?? null))) {
            $hit['distance'] = $row['distance']['value'];
        }

        return $hit;
    }

    /**
     * @param  array<string,mixed>  $offer
     * @return array<string,mixed>|null
     */
    private function mapOffer(string $hotelId, array $offer): ?array
    {
        if (
            ! is_string($offer['id'] ?? null) || $offer['id'] === ''
            || ! is_string($offer['checkInDate'] ?? null)
            || ! is_string($offer['checkOutDate'] ?? null)
            || ! is_array($offer['price'] ?? null)
            || ! is_string($offer['price']['total'] ?? null)
            || ! is_string($offer['price']['currency'] ?? null)
        ) {
            return null;
        }
        if (! is_numeric($offer['price']['total'])) {
            return null;
        }
        $total = (float) $offer['price']['total'];
        if (! is_finite($total)) {
            return null;
        }
        $out = [
            'offerId' => $offer['id'],
            'hotelId' => $hotelId,
            'checkInDate' => $offer['checkInDate'],
            'checkOutDate' => $offer['checkOutDate'],
            'price' => ['total' => $total, 'currency' => $offer['price']['currency']],
        ];
        $description = is_array($offer['room'] ?? null) && is_array($offer['room']['description'] ?? null)
            ? ($offer['room']['description']['text'] ?? null)
            : null;
        if (is_string($description) && $description !== '') {
            $out['roomDescription'] = $description;
        }
        if (is_array($offer['guests'] ?? null) && (is_int($offer['guests']['adults'] ?? null) || is_float($offer['guests']['adults'] ?? null))) {
            $out['adults'] = $offer['guests']['adults'];
        }
        if (is_string($offer['rateCode'] ?? null) && $offer['rateCode'] !== '') {
            $out['rateCode'] = $offer['rateCode'];
        }
        if (is_array($offer['policies'] ?? null) && is_array($offer['policies']['cancellations'] ?? null)) {
            $policies = $offer['policies']['cancellations'];
            if ($policies === []) {
                $out['refundable'] = true;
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
                    $out['refundable'] = true;
                } elseif ($anyPositive) {
                    $out['refundable'] = false;
                }
            }
        }

        return $out;
    }
}
