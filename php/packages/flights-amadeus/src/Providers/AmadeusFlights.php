<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;

final class AmadeusFlights
{
    public const RATE_LIMITED = 'RATE_LIMITED';

    public const MISSING_CREDENTIALS = 'MISSING_CREDENTIALS';

    public const UNKNOWN_OFFER = 'UNKNOWN_OFFER';

    public const UPSTREAM_ERROR = 'UPSTREAM_ERROR';

    private const DEFAULT_TEST_BASE_URL = 'https://test.api.amadeus.com';

    private const DEFAULT_PRODUCTION_BASE_URL = 'https://api.amadeus.com';

    private const DEFAULT_OFFER_CACHE_SIZE = 1000;

    private const TOKEN_EXPIRY_SAFETY_MARGIN_S = 30;

    /** @var array<string,string> */
    private const CABIN_TO_AMADEUS = [
        'economy' => 'ECONOMY',
        'premium-economy' => 'PREMIUM_ECONOMY',
        'business' => 'BUSINESS',
        'first' => 'FIRST',
    ];

    /** @var array<string,string> */
    private const AMADEUS_TO_CABIN = [
        'ECONOMY' => 'economy',
        'PREMIUM_ECONOMY' => 'premium-economy',
        'BUSINESS' => 'business',
        'FIRST' => 'first',
    ];

    /** @var array<string,string> */
    private const AMADEUS_TO_TRAVELER_TYPE = [
        'ADULT' => 'adult',
        'CHILD' => 'child',
        'HELD_INFANT' => 'held-infant',
        'SEATED_INFANT' => 'seated-infant',
    ];

    private string $baseUrl;

    private int $offerCacheSize;

    /** @var array<string,array<string,mixed>> */
    private array $offerCache = [];

    private ?string $accessToken = null;

    private int $tokenExpiresAtMs = 0;

    /**
     * @param  array{clientId?:string|null,clientSecret?:string|null,useProduction?:bool,baseUrl?:string|null,timeout?:int,offerCacheSize?:int}  $config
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
        $this->offerCacheSize = $config['offerCacheSize'] ?? self::DEFAULT_OFFER_CACHE_SIZE;
    }

    /**
     * @param  array<string,mixed>  $options
     * @return list<array<string,mixed>>
     */
    public function searchFlights(array $options): array
    {
        $this->ensureCredentials();
        $url = $this->buildSearchUrl($options);
        $token = $this->ensureToken();
        $data = $this->fetchAuthenticated($url, 'GET', null, $token);
        $offers = is_array($data['data'] ?? null) ? $data['data'] : [];
        $mapped = [];
        foreach ($offers as $raw) {
            if (! is_array($raw)) {
                continue;
            }
            $id = is_string($raw['id'] ?? null) ? $raw['id'] : '';
            if ($id !== '') {
                $this->cacheOffer($id, $raw);
            }
            $mapped[] = $this->mapOffer($raw);
        }

        return $mapped;
    }

    /** @return array<string,mixed> */
    public function getOffer(string $offerId): array
    {
        $cached = $this->offerCache[$offerId] ?? null;
        if ($cached === null) {
            throw new AmadeusFlightsError(
                self::UNKNOWN_OFFER,
                "Amadeus offer '{$offerId}' is not in the local cache. Call searchFlights() before getOffer()/priceOffer().",
                offerId: $offerId,
            );
        }
        $this->ensureCredentials();
        $token = $this->ensureToken();
        $body = json_encode([
            'data' => [
                'type' => 'flight-offers-pricing',
                'flightOffers' => [$cached],
            ],
        ], JSON_THROW_ON_ERROR);
        $data = $this->fetchAuthenticated($this->baseUrl.'/v1/shopping/flight-offers/pricing', 'POST', $body, $token);
        $flightOffers = is_array($data['data']['flightOffers'] ?? null) ? $data['data']['flightOffers'] : [];
        $priced = is_array($flightOffers[0] ?? null) ? $flightOffers[0] : null;
        if ($priced === null) {
            throw new AmadeusFlightsError(self::UPSTREAM_ERROR, 'Amadeus API request failed with status 502', status: 502);
        }

        return $this->mapOfferDetail($priced);
    }

    /** @return array<string,mixed> */
    public function priceOffer(string $offerId): array
    {
        $cached = $this->offerCache[$offerId] ?? null;
        if ($cached === null) {
            throw new AmadeusFlightsError(
                self::UNKNOWN_OFFER,
                "Amadeus offer '{$offerId}' is not in the local cache. Call searchFlights() before getOffer()/priceOffer().",
                offerId: $offerId,
            );
        }
        $this->ensureCredentials();
        $token = $this->ensureToken();
        $body = json_encode([
            'data' => [
                'type' => 'flight-offers-pricing',
                'flightOffers' => [$cached],
            ],
        ], JSON_THROW_ON_ERROR);
        $data = $this->fetchAuthenticated($this->baseUrl.'/v1/shopping/flight-offers/pricing', 'POST', $body, $token);
        $flightOffers = is_array($data['data']['flightOffers'] ?? null) ? $data['data']['flightOffers'] : [];
        $priced = is_array($flightOffers[0] ?? null) ? $flightOffers[0] : null;
        if ($priced === null) {
            throw new AmadeusFlightsError(self::UPSTREAM_ERROR, 'Amadeus API request failed with status 502', status: 502);
        }
        $price = is_array($priced['price'] ?? null) ? $priced['price'] : [];
        $totalRaw = $price['grandTotal'] ?? ($price['total'] ?? '0');
        $travelerPricings = is_array($priced['travelerPricings'] ?? null)
            ? array_values(array_map($this->mapTravelerPricing(...), array_filter($priced['travelerPricings'], 'is_array')))
            : null;

        return [
            'offerId' => $offerId,
            'price' => is_numeric($totalRaw) ? (float) $totalRaw : 0.0,
            'currency' => is_string($price['currency'] ?? null) ? $price['currency'] : '',
            'travelerPricings' => $travelerPricings,
            'pricedAt' => gmdate('Y-m-d\TH:i:s.000\Z'),
        ];
    }

    /** @return array{id:string,secret:string} */
    private function ensureCredentials(): array
    {
        $id = $this->config['clientId'] ?? null;
        $secret = $this->config['clientSecret'] ?? null;
        if (! is_string($id) || $id === '' || ! is_string($secret) || $secret === '') {
            throw new AmadeusFlightsError(
                self::MISSING_CREDENTIALS,
                'Amadeus provider is missing client credentials. Set AMADEUS_CLIENT_ID and AMADEUS_CLIENT_SECRET, or pass clientId/clientSecret to createProvider().',
            );
        }

        return ['id' => $id, 'secret' => $secret];
    }

    private function ensureToken(): string
    {
        $now = (int) floor(microtime(true) * 1000);
        if ($this->accessToken !== null && $now < $this->tokenExpiresAtMs) {
            return $this->accessToken;
        }
        $creds = $this->ensureCredentials();
        $response = $this->http->request('POST', $this->baseUrl.'/v1/security/oauth2/token', [
            'http_errors' => false,
            'headers' => [
                'Content-Type' => 'application/x-www-form-urlencoded',
                'Accept' => 'application/json',
            ],
            'body' => http_build_query([
                'grant_type' => 'client_credentials',
                'client_id' => $creds['id'],
                'client_secret' => $creds['secret'],
            ]),
        ]);
        $status = $response->getStatusCode();
        if ($status === 429) {
            throw new AmadeusFlightsError(
                self::RATE_LIMITED,
                'Amadeus OAuth token request rate limited (HTTP 429)',
                status: 429,
                retryAfterSeconds: self::parseRetryAfter($response->getHeaderLine('Retry-After')),
            );
        }
        if ($status < 200 || $status >= 300) {
            throw new AmadeusFlightsError(self::UPSTREAM_ERROR, "Amadeus API request failed with status {$status}", status: $status);
        }
        $fresh = json_decode((string) $response->getBody(), true, 512, JSON_THROW_ON_ERROR);
        $accessToken = is_array($fresh) && is_string($fresh['access_token'] ?? null) ? $fresh['access_token'] : '';
        $expiresIn = is_array($fresh) && is_numeric($fresh['expires_in'] ?? null) ? (int) $fresh['expires_in'] : 0;
        $this->accessToken = $accessToken;
        $this->tokenExpiresAtMs = $now + max(0, ($expiresIn - self::TOKEN_EXPIRY_SAFETY_MARGIN_S) * 1000);

        return $this->accessToken;
    }

    /** @return array<string,mixed> */
    private function fetchAuthenticated(string $url, string $method, ?string $body, string $token): array
    {
        $headers = [
            'Accept' => 'application/json',
            'Authorization' => 'Bearer '.$token,
        ];
        $options = [
            'http_errors' => false,
            'headers' => $headers,
        ];
        if ($body !== null) {
            $options['headers']['Content-Type'] = 'application/vnd.amadeus+json';
            $options['body'] = $body;
        }
        $response = $this->http->request($method, $url, $options);
        $status = $response->getStatusCode();
        if ($status === 429) {
            throw new AmadeusFlightsError(
                self::RATE_LIMITED,
                'Amadeus API rate limit exceeded (HTTP 429)',
                status: 429,
                retryAfterSeconds: self::parseRetryAfter($response->getHeaderLine('Retry-After')),
            );
        }
        if ($status < 200 || $status >= 300) {
            throw new AmadeusFlightsError(self::UPSTREAM_ERROR, "Amadeus API request failed with status {$status}", status: $status);
        }
        $decoded = json_decode((string) $response->getBody(), true, 512, JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }

    /** @param array<string,mixed> $options */
    private function buildSearchUrl(array $options): string
    {
        $cabin = is_string($options['cabin'] ?? null) ? $options['cabin'] : 'economy';
        $params = [
            'originLocationCode' => is_string($options['origin'] ?? null) ? $options['origin'] : '',
            'destinationLocationCode' => is_string($options['destination'] ?? null) ? $options['destination'] : '',
            'departureDate' => is_string($options['departureDate'] ?? null) ? $options['departureDate'] : '',
            'adults' => (string) (is_numeric($options['adults'] ?? null) ? (int) $options['adults'] : 1),
            'travelClass' => self::CABIN_TO_AMADEUS[$cabin] ?? 'ECONOMY',
            'nonStop' => 'false',
        ];
        if (is_string($options['returnDate'] ?? null) && $options['returnDate'] !== '') {
            $params['returnDate'] = $options['returnDate'];
        }
        if (is_numeric($options['children'] ?? null) && (int) $options['children'] > 0) {
            $params['children'] = (string) (int) $options['children'];
        }
        if (is_numeric($options['infants'] ?? null) && (int) $options['infants'] > 0) {
            $params['infants'] = (string) (int) $options['infants'];
        }
        if (is_numeric($options['maxResults'] ?? null) && (int) $options['maxResults'] > 0) {
            $params['max'] = (string) (int) $options['maxResults'];
        }

        return $this->baseUrl.'/v2/shopping/flight-offers?'.http_build_query($params);
    }

    /** @param array<string,mixed> $offer */
    private function cacheOffer(string $id, array $offer): void
    {
        unset($this->offerCache[$id]);
        $this->offerCache[$id] = $offer;
        while (count($this->offerCache) > $this->offerCacheSize) {
            $oldest = array_key_first($this->offerCache);
            if ($oldest === null) {
                break;
            }
            unset($this->offerCache[$oldest]);
        }
    }

    private static function parseRetryAfter(string $value): ?int
    {
        $trimmed = trim($value);
        if ($trimmed === '') {
            return null;
        }
        if (is_numeric($trimmed) && (float) $trimmed >= 0) {
            return (int) floor((float) $trimmed);
        }
        $ts = strtotime($trimmed);
        if ($ts !== false) {
            $delta = $ts - time();

            return $delta > 0 ? $delta : 0;
        }

        return null;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return array<string,mixed>
     */
    private function mapSegment(array $raw): array
    {
        $dep = is_array($raw['departure'] ?? null) ? $raw['departure'] : [];
        $arr = is_array($raw['arrival'] ?? null) ? $raw['arrival'] : [];
        $aircraft = is_array($raw['aircraft'] ?? null) ? $raw['aircraft'] : [];

        return [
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
            'carrier' => is_string($raw['carrierCode'] ?? null) ? $raw['carrierCode'] : '',
            'flightNumber' => is_string($raw['number'] ?? null) ? $raw['number'] : '',
            'aircraft' => is_string($aircraft['code'] ?? null) ? $aircraft['code'] : null,
            'duration' => is_string($raw['duration'] ?? null) ? $raw['duration'] : null,
        ];
    }

    /** @param list<mixed> $itineraries */
    private static function sumItineraryDurations(array $itineraries): string
    {
        $totalMinutes = 0;
        foreach ($itineraries as $it) {
            if (! is_array($it) || ! is_string($it['duration'] ?? null)) {
                continue;
            }
            if (preg_match('/^PT(?:(\d+)H)?(?:(\d+)M)?$/', $it['duration'], $m) !== 1) {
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
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private function mapTravelerPricing(array $row): array
    {
        $priceBlock = is_array($row['price'] ?? null) ? $row['price'] : [];
        $total = is_string($priceBlock['total'] ?? null) && $priceBlock['total'] !== '' ? (float) $priceBlock['total'] : 0.0;
        $typeKey = is_string($row['travelerType'] ?? null) ? $row['travelerType'] : '';
        $fareDetails = is_array($row['fareDetailsBySegment'] ?? null) ? $row['fareDetailsBySegment'] : [];
        $cabin = null;
        if ($fareDetails !== [] && is_array($fareDetails[0] ?? null) && is_string($fareDetails[0]['cabin'] ?? null) && $fareDetails[0]['cabin'] !== '') {
            $firstCabin = $fareDetails[0]['cabin'];
            $allSame = true;
            foreach ($fareDetails as $fd) {
                if (! is_array($fd) || ($fd['cabin'] ?? null) !== $firstCabin) {
                    $allSame = false;
                    break;
                }
            }
            if ($allSame) {
                $cabin = self::AMADEUS_TO_CABIN[$firstCabin] ?? null;
            }
        }

        return [
            'travelerId' => is_string($row['travelerId'] ?? null) ? $row['travelerId'] : '',
            'travelerType' => self::AMADEUS_TO_TRAVELER_TYPE[$typeKey] ?? 'adult',
            'price' => $total,
            'cabin' => $cabin,
        ];
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return array<string,mixed>
     */
    private function mapOffer(array $raw): array
    {
        $itineraries = is_array($raw['itineraries'] ?? null) ? array_values($raw['itineraries']) : [];
        $segments = [];
        foreach ($itineraries as $it) {
            if (! is_array($it) || ! is_array($it['segments'] ?? null)) {
                continue;
            }
            foreach ($it['segments'] as $seg) {
                if (is_array($seg)) {
                    $segments[] = $this->mapSegment($seg);
                }
            }
        }
        $price = is_array($raw['price'] ?? null) ? $raw['price'] : [];
        $totalRaw = $price['grandTotal'] ?? ($price['total'] ?? '0');

        return [
            'id' => is_string($raw['id'] ?? null) ? $raw['id'] : '',
            'price' => is_numeric($totalRaw) ? (float) $totalRaw : 0.0,
            'currency' => is_string($price['currency'] ?? null) ? $price['currency'] : '',
            'segments' => $segments,
            'duration' => self::sumItineraryDurations($itineraries),
        ];
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return array<string,mixed>
     */
    private function mapOfferDetail(array $raw): array
    {
        $base = $this->mapOffer($raw);
        $base['travelerPricings'] = is_array($raw['travelerPricings'] ?? null)
            ? array_values(array_map($this->mapTravelerPricing(...), array_filter($raw['travelerPricings'], 'is_array')))
            : null;

        return $base;
    }
}
