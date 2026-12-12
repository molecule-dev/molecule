<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\AmadeusFlights;
use Molecule\Providers\AmadeusFlightsError;
use Molecule\Providers\AmadeusHotels;
use Molecule\Providers\AmadeusHotelsError;
use Molecule\Providers\AmadeusTravel;
use Molecule\Providers\EasyPostShipping;
use Molecule\Providers\ShippoShipping;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use Psr\Http\Message\ResponseInterface;
use RuntimeException;
use Symfony\Component\Process\Process;

final class ShippingTravelProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/shipping-travel-providers.mjs', $kind]);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /**
     * @param  list<Response>  $responses
     * @param  array<array{request:RequestInterface,response:ResponseInterface|null,error:mixed,options:array<mixed>}>  $history
     *
     * @param-out array<array{request:RequestInterface,response:ResponseInterface|null,error:mixed,options:array<mixed>}>|\ArrayAccess<int,array{request:RequestInterface,response:ResponseInterface|null,error:mixed,options:array<mixed>}> $history
     */
    private function mockClient(array $responses, array &$history): Client
    {
        $stack = HandlerStack::create(new MockHandler($responses));
        $stack->push(Middleware::history($history));

        return new Client(['handler' => $stack]);
    }

    /**
     * @param  array<array{request:RequestInterface,response:ResponseInterface|null,error:mixed,options:array<mixed>}>|\ArrayAccess<int,array{request:RequestInterface,response:ResponseInterface|null,error:mixed,options:array<mixed>}>  $history
     * @return list<array{method:string,url:string,headers:array<string,string>,body:?string}>
     */
    private function extractCalls(array|\ArrayAccess $history): array
    {
        $calls = [];
        if (is_array($history)) {
            foreach ($history as $entry) {
                $req = $entry['request'];
                $headers = [];
                foreach ($req->getHeaders() as $k => $vals) {
                    $lk = strtolower($k);
                    if (in_array($lk, ['authorization', 'accept', 'content-type'], true)) {
                        $headers[$lk] = implode(', ', $vals);
                    }
                }
                $rawBody = (string) $req->getBody();
                $calls[] = [
                    'method' => $req->getMethod(),
                    'url' => (string) $req->getUri(),
                    'headers' => $headers,
                    'body' => $rawBody !== '' ? $rawBody : null,
                ];
            }
        }

        return $calls;
    }

    public function test_shipping_easypost(): void
    {
        $ref = $this->reference('shipping-easypost');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'id' => 'shp_101',
                'rates' => [[
                    'id' => 'rate_1', 'carrier' => 'USPS', 'service' => 'Priority',
                    'rate' => '9.45', 'currency' => 'USD', 'delivery_days' => 2,
                    'delivery_date' => '2026-12-20T18:00:00Z',
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'id' => 'shp_101', 'tracking_code' => '9400111899223',
                'postage_label' => ['label_url' => 'https://labels.test/shp_101.png'],
                'selected_rate' => ['id' => 'rate_1', 'carrier' => 'USPS', 'service' => 'Priority', 'rate' => '9.45', 'currency' => 'USD'],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'carrier' => 'USPS', 'tracking_code' => '9400111899223', 'status' => 'in_transit',
                'est_delivery_date' => '2026-12-20T18:00:00Z',
                'tracking_details' => [[
                    'datetime' => '2026-12-18T12:00:00Z', 'status' => 'in_transit', 'message' => 'Departed facility',
                    'tracking_location' => ['city' => 'Denver', 'state' => 'CO', 'country' => 'US'],
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(401, [], 'Invalid key EZTKtestsecret123'),
        ], $history);

        $provider = new EasyPostShipping(['apiKey' => 'EZTKtestsecret123', 'apiUrl' => 'https://easypost.test/v2'], $client);
        $carriers = $provider->listSupportedCarriers();
        $quote = $provider->createShipment([
            'from' => ['name' => 'Alice', 'street1' => '1 Main', 'city' => 'SF', 'state' => 'CA', 'postalCode' => '94105', 'country' => 'US'],
            'to' => ['name' => 'Bob', 'street1' => '2 Oak', 'city' => 'NYC', 'state' => 'NY', 'postalCode' => '10001', 'country' => 'US'],
            'parcels' => [['length' => 25.4, 'width' => 12.7, 'height' => 10.16, 'distanceUnit' => 'cm', 'weight' => 1, 'massUnit' => 'kg']],
        ]);
        $label = $provider->createLabel($quote['shipmentId'], $quote['rates'][0]);
        $provider->voidLabel((string) $label['id']);
        $tracking = $provider->trackPackage('usps', '9400111899223');

        $multiError = '';
        try {
            $provider->createShipment([
                'from' => ['street1' => '1', 'city' => 'SF', 'postalCode' => '94105', 'country' => 'US'],
                'to' => ['street1' => '2', 'city' => 'NY', 'postalCode' => '10001', 'country' => 'US'],
                'parcels' => [
                    ['length' => 1, 'width' => 1, 'height' => 1, 'weight' => 1],
                    ['length' => 2, 'width' => 2, 'height' => 2, 'weight' => 2],
                ],
            ]);
        } catch (RuntimeException $e) {
            $multiError = $e->getMessage();
        }
        $apiError = '';
        try {
            $provider->voidLabel('shp_bad');
        } catch (RuntimeException $e) {
            $apiError = $e->getMessage();
        }

        self::assertSame($ref['carriers'], $carriers);
        self::assertSame($ref['quote'], $quote);
        self::assertSame($ref['label'], $label);
        self::assertSame($ref['tracking'], $tracking);
        self::assertSame($ref['multiError'], $multiError);
        self::assertSame($ref['apiError'], $apiError);
        self::assertStringNotContainsString('EZTKtestsecret123', $apiError);

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['method'], $calls[$i]['method']);
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
            self::assertSame($expectedCall['headers']['authorization'], $calls[$i]['headers']['authorization']);
            if ($expectedCall['body'] !== null) {
                self::assertEquals(json_decode($expectedCall['body'], true), json_decode((string) $calls[$i]['body'], true));
            }
        }
    }

    public function test_shipping_shippo(): void
    {
        $ref = $this->reference('shipping-shippo');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'object_id' => 'shp_sp_1',
                'rates' => [[
                    'object_id' => 'rt_sp_1', 'provider' => 'UPS',
                    'servicelevel' => ['name' => 'Ground', 'token' => 'ups_ground'],
                    'amount' => '12.50', 'currency' => 'USD', 'estimated_days' => 3,
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'object_id' => 'tx_1', 'status' => 'SUCCESS', 'tracking_number' => '1Z999',
                'label_url' => 'https://shippo.test/tx_1.pdf',
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{"object_id":"ref_1"}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'carrier' => 'UPS', 'tracking_number' => '1Z999',
                'tracking_status' => ['status' => 'TRANSIT'],
                'eta' => '2026-12-21T15:00:00Z',
                'tracking_history' => [[
                    'status' => 'DELIVERED', 'status_details' => 'Left at front door',
                    'status_date' => '2026-12-21T14:30:00Z',
                    'location' => ['city' => 'Austin', 'state' => 'TX', 'country' => 'US'],
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(403, [], 'Rejected shippo_test_abc123'),
        ], $history);

        $provider = new ShippoShipping(['apiKey' => 'shippo_test_abc123', 'apiUrl' => 'https://shippo.test'], $client);
        $carriers = $provider->listSupportedCarriers();
        $quote = $provider->createShipment([
            'from' => ['street1' => '1 Main', 'city' => 'SF', 'postalCode' => '94105', 'country' => 'US'],
            'to' => ['street1' => '2 Oak', 'city' => 'NYC', 'postalCode' => '10001', 'country' => 'US'],
            'parcels' => [
                ['length' => 10, 'width' => 5, 'height' => 4, 'weight' => 2],
                ['length' => 8, 'width' => 4, 'height' => 3, 'distanceUnit' => 'cm', 'weight' => 500, 'massUnit' => 'g'],
            ],
        ]);
        $label = $provider->createLabel($quote['shipmentId'], $quote['rates'][0]);
        $provider->voidLabel((string) $label['id']);
        $tracking = $provider->trackPackage('UPS', '1Z999');

        $apiError = '';
        try {
            $provider->voidLabel('tx_bad');
        } catch (RuntimeException $e) {
            $apiError = $e->getMessage();
        }

        self::assertSame($ref['carriers'], $carriers);
        self::assertSame($ref['quote'], $quote);
        self::assertSame($ref['label'], $label);
        self::assertSame($ref['tracking'], $tracking);
        self::assertSame($ref['apiError'], $apiError);
        self::assertStringNotContainsString('shippo_test_abc123', $apiError);

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['method'], $calls[$i]['method']);
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
            self::assertSame($expectedCall['headers']['authorization'], $calls[$i]['headers']['authorization']);
            if ($expectedCall['body'] !== null) {
                self::assertEquals(json_decode($expectedCall['body'], true), json_decode((string) $calls[$i]['body'], true));
            }
        }
    }

    public function test_flights_amadeus(): void
    {
        $ref = $this->reference('flights-amadeus');
        $history = [];
        $offerRaw = [
            'type' => 'flight-offer', 'id' => 'off_1',
            'itineraries' => [[
                'duration' => 'PT5H30M',
                'segments' => [[
                    'departure' => ['iataCode' => 'SFO', 'at' => '2026-12-25T08:00:00', 'terminal' => '2'],
                    'arrival' => ['iataCode' => 'JFK', 'at' => '2026-12-25T16:30:00'],
                    'carrierCode' => 'UA', 'number' => '100', 'aircraft' => ['code' => '789'], 'duration' => 'PT5H30M',
                ]],
            ]],
            'price' => ['total' => '310.00', 'grandTotal' => '325.50', 'currency' => 'USD'],
        ];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '{"access_token":"tok_fl_1","expires_in":1799,"token_type":"Bearer"}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['data' => [$offerRaw]], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [
                    'type' => 'flight-offers-pricing',
                    'flightOffers' => [array_merge($offerRaw, [
                        'travelerPricings' => [[
                            'travelerId' => '1', 'travelerType' => 'ADULT',
                            'price' => ['total' => '325.50', 'currency' => 'USD'],
                            'fareDetailsBySegment' => [['segmentId' => '1', 'cabin' => 'BUSINESS']],
                        ]],
                    ])],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [
                    'type' => 'flight-offers-pricing',
                    'flightOffers' => [[
                        'type' => 'flight-offer', 'id' => 'off_1', 'itineraries' => [],
                        'price' => ['total' => '310.00', 'grandTotal' => '330.00', 'currency' => 'USD'],
                        'travelerPricings' => [[
                            'travelerId' => '1', 'travelerType' => 'CHILD',
                            'price' => ['total' => '330.00', 'currency' => 'USD'],
                            'fareDetailsBySegment' => [['segmentId' => '1', 'cabin' => 'ECONOMY']],
                        ]],
                    ]],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(429, ['Retry-After' => '45'], '{}'),
        ], $history);

        $p = new AmadeusFlights(['clientId' => 'cid', 'clientSecret' => 'csec', 'baseUrl' => 'https://amadeus.test'], $client);
        $offers = $p->searchFlights([
            'origin' => 'SFO', 'destination' => 'JFK', 'departureDate' => '2026-12-25',
            'adults' => 2, 'children' => 1, 'cabin' => 'business', 'maxResults' => 5,
        ]);
        $detail = $p->getOffer('off_1');
        $priced = $p->priceOffer('off_1');
        unset($priced['pricedAt']);

        $unknownCode = '';
        try {
            $p->getOffer('missing');
        } catch (AmadeusFlightsError $e) {
            $unknownCode = $e->errorCode;
        }
        $rateErr = null;
        try {
            $p->searchFlights(['origin' => 'SFO', 'destination' => 'LAX', 'departureDate' => '2026-12-26']);
        } catch (AmadeusFlightsError $e) {
            $rateErr = ['code' => $e->errorCode, 'retryAfterSeconds' => $e->retryAfterSeconds];
        }

        self::assertEquals($ref['offers'], $offers);
        self::assertEquals($ref['detail'], $detail);
        self::assertEquals($ref['priced'], $priced);
        self::assertSame($ref['unknownCode'], $unknownCode);
        self::assertSame($ref['rateErr'], $rateErr);

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['method'], $calls[$i]['method']);
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
        }
    }

    public function test_hotels_amadeus(): void
    {
        $ref = $this->reference('hotels-amadeus');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '{"access_token":"tok_ht_1","expires_in":1799,"token_type":"Bearer"}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [[
                    'hotelId' => 'HTPAR001', 'name' => 'Grand Hotel Paris', 'iataCode' => 'PAR', 'rating' => '5',
                    'geoCode' => ['latitude' => 48.8566, 'longitude' => 2.3522],
                    'address' => ['countryCode' => 'FR', 'cityName' => 'Paris', 'lines' => ['1 Rue de Rivoli'], 'postalCode' => '75001'],
                    'distance' => ['value' => 1.2, 'unit' => 'KM'],
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [[
                    'hotel' => ['hotelId' => 'HTPAR001', 'name' => 'Grand Hotel Paris'],
                    'offers' => [
                        ['id' => 'ho_2', 'checkInDate' => '2026-12-25', 'checkOutDate' => '2026-12-27', 'price' => ['total' => '420.00', 'currency' => 'EUR']],
                        ['id' => 'ho_1', 'checkInDate' => '2026-12-25', 'checkOutDate' => '2026-12-27', 'price' => ['total' => '350.00', 'currency' => 'EUR'], 'policies' => ['cancellations' => [['numberOfNights' => 0]]]],
                    ],
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [[
                    'hotel' => ['hotelId' => 'HTPAR001', 'name' => 'Grand Hotel Paris'],
                    'offers' => [[
                        'id' => 'ho_1', 'checkInDate' => '2026-12-25', 'checkOutDate' => '2026-12-27',
                        'rateCode' => 'RAC', 'guests' => ['adults' => 2],
                        'room' => ['description' => ['text' => 'Deluxe King']],
                        'price' => ['total' => '350.00', 'currency' => 'EUR'],
                        'policies' => ['cancellations' => [['numberOfNights' => 1]]],
                    ]],
                ]],
            ], JSON_THROW_ON_ERROR)),
        ], $history);

        $p = new AmadeusHotels(['clientId' => 'cid', 'clientSecret' => 'csec', 'baseUrl' => 'https://amadeus.test'], $client);
        $hotels = $p->searchHotels([
            'cityCode' => 'PAR', 'checkInDate' => '2026-12-25', 'checkOutDate' => '2026-12-27',
            'adults' => 2, 'rooms' => 1, 'ratings' => [4, 5],
        ]);
        $offers = $p->getHotelOffers('HTPAR001', ['checkInDate' => '2026-12-25', 'checkOutDate' => '2026-12-27', 'adults' => 2]);
        $bookErr = '';
        try {
            $p->bookHotel('ho_1', ['firstName' => 'A', 'lastName' => 'B', 'email' => 'a@b.c']);
        } catch (AmadeusHotelsError $e) {
            $bookErr = $e->errorCode;
        }

        self::assertEquals($ref['hotels'], $hotels);
        self::assertEquals($ref['offers'], $offers);
        self::assertSame($ref['bookErr'], $bookErr);

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['method'], $calls[$i]['method']);
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
        }
    }

    public function test_travel_amadeus(): void
    {
        $ref = $this->reference('travel-amadeus');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '{"access_token":"tok_tr_1","expires_in":1799,"token_type":"Bearer"}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [[
                    'id' => 'tf_1',
                    'itineraries' => [[
                        'duration' => 'PT2H15M',
                        'segments' => [[
                            'departure' => ['iataCode' => 'LHR', 'at' => '2026-12-25T09:00:00', 'terminal' => '5'],
                            'arrival' => ['iataCode' => 'CDG', 'at' => '2026-12-25T11:15:00'],
                            'carrierCode' => 'BA', 'number' => '304', 'duration' => 'PT2H15M',
                        ]],
                    ]],
                    'price' => ['total' => '180.00', 'currency' => 'EUR'],
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{"data":[{"hotelId":"HTCDG01","name":"Hotel Louvre","rating":"4"}]}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [[
                    'hotel' => ['hotelId' => 'HTCDG01', 'name' => 'Hotel Louvre', 'rating' => '4'],
                    'offers' => [[
                        'id' => 'tho_1', 'checkInDate' => '2026-12-25', 'checkOutDate' => '2026-12-28',
                        'room' => ['description' => ['text' => 'Standard Double']],
                        'price' => ['total' => '299.00', 'currency' => 'EUR'],
                        'policies' => ['cancellations' => []],
                    ]],
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{"data":[{"iataCode":"CDG","geoCode":{"latitude":48.8566,"longitude":2.3522}}]}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [[
                    'id' => 'act_1', 'name' => 'Louvre Guided Tour', 'shortDescription' => 'Skip the line tour',
                    'geoCode' => ['latitude' => 48.8606, 'longitude' => 2.3376],
                    'pictures' => ['https://img.test/louvre.jpg'],
                    'bookingLink' => 'https://book.test/louvre',
                    'minimumDuration' => 'PT2H',
                    'price' => ['amount' => '55.00', 'currencyCode' => 'EUR'],
                ]],
            ], JSON_THROW_ON_ERROR)),
        ], $history);

        $p = new AmadeusTravel(['clientId' => 'cid', 'clientSecret' => 'csec', 'baseUrl' => 'https://amadeus.test'], $client);
        $trip = $p->searchTripOptions([
            'origin' => 'LHR', 'destination' => 'CDG', 'departureDate' => '2026-12-25', 'returnDate' => '2026-12-28',
            'travelers' => ['adults' => 2],
            'includeFlights' => true, 'includeHotels' => true, 'includeActivities' => true,
            'maxResultsPerCategory' => 5,
        ]);
        $cars = $p->searchCars(['pickupLocation' => 'CDG', 'pickupDate' => '2026-12-25', 'dropoffDate' => '2026-12-28']);

        self::assertEquals($ref['trip'], $trip);
        self::assertSame($ref['cars'], $cars);

        $callUrls = array_map(static fn (array $c): string => $c['method'].' '.$c['url'], $this->extractCalls($history));
        sort($callUrls);
        self::assertSame($ref['callUrls'], $callUrls);
    }
}
