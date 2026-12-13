<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final class ShippoShipping
{
    private const DEFAULT_API_URL = 'https://api.goshippo.com';

    /** @var list<string> */
    private const SUPPORTED_CARRIERS = [
        'usps',
        'ups',
        'fedex',
        'dhl_express',
        'dhl_ecommerce',
        'canada_post',
        'royal_mail',
        'australia_post',
        'aramex',
        'on_trac',
        'lasership',
        'purolator',
    ];

    /** @param array{apiKey?:string|null,apiUrl?:string|null} $config */
    public function __construct(
        private readonly array $config = [],
        private readonly ClientInterface $http = new Client,
    ) {}

    /** @return list<string> */
    public function listSupportedCarriers(): array
    {
        return self::SUPPORTED_CARRIERS;
    }

    /**
     * @param  array<string,mixed>  $shipment
     * @return array{shipmentId:string,rates:list<array<string,mixed>>}
     */
    public function createShipment(array $shipment): array
    {
        $parcels = is_array($shipment['parcels'] ?? null) ? array_values($shipment['parcels']) : [];
        if ($parcels === []) {
            throw new RuntimeException('createShipment requires at least one parcel.');
        }

        $shippoParcels = [];
        foreach ($parcels as $parcel) {
            if (is_array($parcel)) {
                $shippoParcels[] = $this->toShippoParcel($parcel);
            }
        }

        $body = [
            'address_from' => $this->toShippoAddress(is_array($shipment['from'] ?? null) ? $shipment['from'] : []),
            'address_to' => $this->toShippoAddress(is_array($shipment['to'] ?? null) ? $shipment['to'] : []),
            'parcels' => $shippoParcels,
            'async' => false,
        ];

        $result = $this->request('/shipments/', 'POST', $body);
        $rawRates = is_array($result['rates'] ?? null) ? $result['rates'] : [];
        $rates = [];
        foreach ($rawRates as $rate) {
            if (is_array($rate)) {
                $rates[] = $this->toShippingRate($rate);
            }
        }

        return [
            'shipmentId' => is_string($result['object_id'] ?? null) ? $result['object_id'] : '',
            'rates' => $rates,
        ];
    }

    /**
     * @param  array<string,mixed>  $shipment
     * @return list<array<string,mixed>>
     */
    public function getRates(array $shipment): array
    {
        return $this->createShipment($shipment)['rates'];
    }

    /**
     * @param  array<string,mixed>  $rate
     * @return array<string,mixed>
     */
    public function createLabel(string $shipmentId, array $rate): array
    {
        $rateId = is_string($rate['rateId'] ?? null) ? $rate['rateId'] : '';
        if ($rateId === '') {
            throw new RuntimeException('createLabel requires rate.rateId from a prior getRates() call.');
        }

        $result = $this->request('/transactions/', 'POST', [
            'rate' => $rateId,
            'label_file_type' => 'PDF',
            'async' => false,
        ]);

        $status = is_string($result['status'] ?? null) ? $result['status'] : '';
        if ($status !== '' && strtoupper($status) !== 'SUCCESS') {
            $messages = [];
            if (is_array($result['messages'] ?? null)) {
                foreach ($result['messages'] as $msg) {
                    if (is_array($msg) && is_string($msg['text'] ?? null) && $msg['text'] !== '') {
                        $messages[] = $msg['text'];
                    }
                }
            }
            $detail = $messages !== [] ? implode('; ', $messages) : $status;
            throw new RuntimeException('Shippo transaction failed: '.self::sanitize($detail));
        }

        $label = [
            'id' => is_string($result['object_id'] ?? null) ? $result['object_id'] : '',
            'trackingNumber' => is_string($result['tracking_number'] ?? null) ? $result['tracking_number'] : '',
            'labelUrl' => is_string($result['label_url'] ?? null) ? $result['label_url'] : '',
            'carrier' => strtolower(is_string($rate['carrier'] ?? null) ? $rate['carrier'] : ''),
            'service' => is_string($rate['service'] ?? null) ? $rate['service'] : '',
        ];
        if (array_key_exists('amount', $rate) && $rate['amount'] !== null) {
            $label['amount'] = $rate['amount'];
        }

        return $label;
    }

    public function voidLabel(string $labelId): void
    {
        $this->request('/refunds/', 'POST', [
            'transaction' => $labelId,
            'async' => false,
        ]);
    }

    /** @return array<string,mixed> */
    public function trackPackage(string $carrier, string $trackingNumber): array
    {
        $encodedCarrier = rawurlencode(strtolower($carrier));
        $encodedTracking = rawurlencode($trackingNumber);
        $result = $this->request("/tracks/{$encodedCarrier}/{$encodedTracking}");

        return $this->toTrackingStatusValue($result);
    }

    public static function sanitize(mixed $input): string
    {
        if ($input instanceof Throwable) {
            $text = $input->getMessage();
        } elseif (is_string($input)) {
            $text = $input;
        } else {
            $encoded = json_encode($input);
            $text = is_string($encoded) ? $encoded : '';
        }

        $text = preg_replace('/shippo_(?:test|live)_[A-Za-z0-9]+/i', '[redacted]', $text) ?? $text;
        $text = preg_replace('/ShippoToken\s+[A-Za-z0-9_-]+/i', 'ShippoToken [redacted]', $text) ?? $text;

        return preg_replace('/Bearer\s+[A-Za-z0-9._-]+/i', 'Bearer [redacted]', $text) ?? $text;
    }

    private function getApiKey(): string
    {
        $key = $this->config['apiKey'] ?? ($_ENV['SHIPPO_API_KEY'] ?? getenv('SHIPPO_API_KEY'));
        if (! is_string($key) || $key === '') {
            throw new RuntimeException('SHIPPO_API_KEY is not set. Shipping label and tracking calls will fail.');
        }

        return $key;
    }

    private function getApiUrl(): string
    {
        $raw = $this->config['apiUrl'] ?? ($_ENV['SHIPPO_API_URL'] ?? getenv('SHIPPO_API_URL'));
        $url = is_string($raw) && $raw !== '' ? $raw : self::DEFAULT_API_URL;

        return rtrim($url, '/');
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>
     */
    private function request(string $path, string $method = 'GET', ?array $body = null): array
    {
        $apiKey = $this->getApiKey();
        $url = $this->getApiUrl().$path;
        $options = [
            'http_errors' => false,
            'headers' => [
                'Authorization' => 'ShippoToken '.$apiKey,
                'Accept' => 'application/json',
            ],
        ];
        if ($body !== null) {
            $options['headers']['Content-Type'] = 'application/json';
            $options['body'] = json_encode($body, JSON_THROW_ON_ERROR);
        }

        try {
            $response = $this->http->request($method, $url, $options);
        } catch (Throwable $error) {
            throw new RuntimeException('Shippo request failed: '.self::sanitize($error), 0, $error);
        }

        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        if ($status < 200 || $status >= 300) {
            $safe = self::sanitize($text !== '' ? $text : 'HTTP '.$status);
            throw new RuntimeException("Shippo API error ({$status}): {$safe}");
        }

        if ($text === '') {
            return [];
        }

        try {
            $decoded = json_decode($text, true, 512, JSON_THROW_ON_ERROR);
        } catch (Throwable $error) {
            throw new RuntimeException('Shippo returned invalid JSON: '.self::sanitize($error), 0, $error);
        }

        return is_array($decoded) ? $decoded : [];
    }

    /**
     * @param  array<string,mixed>  $address
     * @return array<string,mixed>
     */
    private function toShippoAddress(array $address): array
    {
        $out = [
            'street1' => $address['street1'] ?? '',
            'city' => $address['city'] ?? '',
            'zip' => $address['postalCode'] ?? '',
            'country' => $address['country'] ?? '',
        ];
        foreach (['name', 'company', 'street2', 'state', 'phone', 'email'] as $key) {
            if (array_key_exists($key, $address) && $address[$key] !== null) {
                $out[$key] = $address[$key];
            }
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $parcel
     * @return array{length:string,width:string,height:string,distance_unit:string,weight:string,mass_unit:string}
     */
    private function toShippoParcel(array $parcel): array
    {
        return [
            'length' => (string) (is_scalar($parcel['length'] ?? null) ? $parcel['length'] : ''),
            'width' => (string) (is_scalar($parcel['width'] ?? null) ? $parcel['width'] : ''),
            'height' => (string) (is_scalar($parcel['height'] ?? null) ? $parcel['height'] : ''),
            'distance_unit' => is_string($parcel['distanceUnit'] ?? null) ? $parcel['distanceUnit'] : 'in',
            'weight' => (string) (is_scalar($parcel['weight'] ?? null) ? $parcel['weight'] : ''),
            'mass_unit' => is_string($parcel['massUnit'] ?? null) ? $parcel['massUnit'] : 'lb',
        ];
    }

    private static function toTrackingStatus(?string $status): string
    {
        return match (strtoupper($status ?? '')) {
            'PRE_TRANSIT' => 'pre_transit',
            'TRANSIT' => 'in_transit',
            'OUT_FOR_DELIVERY' => 'out_for_delivery',
            'DELIVERED' => 'delivered',
            'AVAILABLE_FOR_PICKUP' => 'available_for_pickup',
            'RETURNED' => 'return_to_sender',
            'FAILURE', 'CANCELLED', 'ERROR' => 'failure',
            default => 'unknown',
        };
    }

    /**
     * @param  array<string,mixed>  $rate
     * @return array<string,mixed>
     */
    private function toShippingRate(array $rate): array
    {
        $servicelevel = is_array($rate['servicelevel'] ?? null) ? $rate['servicelevel'] : [];
        $service = is_string($servicelevel['name'] ?? null)
            ? $servicelevel['name']
            : (is_string($servicelevel['token'] ?? null) ? $servicelevel['token'] : '');

        $out = [
            'carrier' => strtolower(is_string($rate['provider'] ?? null) ? $rate['provider'] : ''),
            'service' => $service,
            'amount' => [
                'amount' => is_string($rate['amount'] ?? null) ? $rate['amount'] : '',
                'currency' => is_string($rate['currency'] ?? null) ? $rate['currency'] : '',
            ],
        ];
        if (is_int($rate['estimated_days'] ?? null)) {
            $out['deliveryEstimate'] = ['businessDays' => $rate['estimated_days']];
        }
        $out['rateId'] = is_string($rate['object_id'] ?? null) ? $rate['object_id'] : '';

        return $out;
    }

    /**
     * @param  array<string,mixed>  $entry
     * @return array<string,mixed>
     */
    private function toTrackingEvent(array $entry): array
    {
        $loc = is_array($entry['location'] ?? null) ? $entry['location'] : [];
        $parts = [];
        foreach (['city', 'state', 'country'] as $k) {
            if (is_string($loc[$k] ?? null) && $loc[$k] !== '') {
                $parts[] = $loc[$k];
            }
        }
        $event = [
            'timestamp' => is_string($entry['status_date'] ?? null) && $entry['status_date'] !== ''
                ? self::toIsoTimestamp($entry['status_date'])
                : '1970-01-01T00:00:00.000Z',
            'status' => self::toTrackingStatus(is_string($entry['status'] ?? null) ? $entry['status'] : null),
            'description' => is_string($entry['status_details'] ?? null) ? $entry['status_details'] : '',
        ];
        if ($parts !== []) {
            $event['location'] = implode(', ', $parts);
        }

        return $event;
    }

    /**
     * @param  array<string,mixed>  $track
     * @return array<string,mixed>
     */
    private function toTrackingStatusValue(array $track): array
    {
        $history = is_array($track['tracking_history'] ?? null) ? $track['tracking_history'] : [];
        $events = [];
        foreach ($history as $entry) {
            if (is_array($entry)) {
                $events[] = $this->toTrackingEvent($entry);
            }
        }
        $trackingStatus = is_array($track['tracking_status'] ?? null) ? $track['tracking_status'] : [];

        $out = [
            'carrier' => strtolower(is_string($track['carrier'] ?? null) ? $track['carrier'] : ''),
            'trackingNumber' => is_string($track['tracking_number'] ?? null) ? $track['tracking_number'] : '',
            'status' => self::toTrackingStatus(is_string($trackingStatus['status'] ?? null) ? $trackingStatus['status'] : null),
            'events' => $events,
        ];
        if (is_string($track['eta'] ?? null) && $track['eta'] !== '') {
            $out['estimatedDelivery'] = ['latest' => self::toIsoTimestamp($track['eta'])];
        }

        return $out;
    }

    private static function toIsoTimestamp(string $value): string
    {
        $dt = new \DateTimeImmutable($value);

        return $dt->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }
}
