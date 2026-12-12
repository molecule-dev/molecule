<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final class EasyPostShipping
{
    private const DEFAULT_API_URL = 'https://api.easypost.com/v2';

    private const CM_PER_IN = 2.54;

    private const OZ_PER_LB = 16.0;

    private const G_PER_OZ = 28.3495;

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
        'amazon_mws',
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
        if (count($parcels) > 1) {
            throw new RuntimeException(
                '@molecule/api-shipping-easypost supports a single parcel per shipment; got '
                .count($parcels).'. An EasyPost shipment accepts exactly one parcel '
                .mb_chr(0x2014, 'UTF-8').' send each parcel as its own shipment, or use '
                .'@molecule/api-shipping-shippo, which quotes multi-piece shipments.'
            );
        }

        $body = [
            'shipment' => [
                'to_address' => $this->toEasyPostAddress(is_array($shipment['to'] ?? null) ? $shipment['to'] : []),
                'from_address' => $this->toEasyPostAddress(is_array($shipment['from'] ?? null) ? $shipment['from'] : []),
                'parcel' => $this->toEasyPostParcel(is_array($parcels[0]) ? $parcels[0] : []),
            ],
        ];

        $result = $this->request('/shipments', 'POST', $body);
        $rawRates = is_array($result['rates'] ?? null) ? $result['rates'] : [];
        $rates = [];
        foreach ($rawRates as $rate) {
            if (is_array($rate)) {
                $rates[] = $this->toShippingRate($rate);
            }
        }

        return [
            'shipmentId' => is_string($result['id'] ?? null) ? $result['id'] : '',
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

        $result = $this->request('/shipments/'.$shipmentId.'/buy', 'POST', [
            'rate' => ['id' => $rateId],
        ]);

        $selected = is_array($result['selected_rate'] ?? null) ? $result['selected_rate'] : null;
        $postageLabel = is_array($result['postage_label'] ?? null) ? $result['postage_label'] : null;
        $carrierSource = is_string($selected['carrier'] ?? null)
            ? $selected['carrier']
            : (is_string($rate['carrier'] ?? null) ? $rate['carrier'] : '');
        $service = is_string($selected['service'] ?? null)
            ? $selected['service']
            : (is_string($rate['service'] ?? null) ? $rate['service'] : '');
        $amount = $selected !== null
            ? [
                'amount' => is_string($selected['rate'] ?? null) ? $selected['rate'] : '',
                'currency' => is_string($selected['currency'] ?? null) ? $selected['currency'] : '',
            ]
            : ($rate['amount'] ?? null);

        $label = [
            'id' => is_string($result['id'] ?? null) ? $result['id'] : '',
            'trackingNumber' => is_string($result['tracking_code'] ?? null) ? $result['tracking_code'] : '',
            'labelUrl' => is_string($postageLabel['label_url'] ?? null) ? $postageLabel['label_url'] : '',
            'carrier' => strtolower($carrierSource),
            'service' => $service,
        ];
        if ($amount !== null) {
            $label['amount'] = $amount;
        }

        return $label;
    }

    public function voidLabel(string $labelId): void
    {
        $this->request('/shipments/'.$labelId.'/refund', 'POST');
    }

    /** @return array<string,mixed> */
    public function trackPackage(string $carrier, string $trackingNumber): array
    {
        $result = $this->request('/trackers', 'POST', [
            'tracker' => [
                'carrier' => $carrier,
                'tracking_code' => $trackingNumber,
            ],
        ]);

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

        $text = preg_replace('/EZ[AT]K[A-Za-z0-9]+/', '[redacted]', $text) ?? $text;
        $text = preg_replace('/Basic\s+[A-Za-z0-9+\/=]+/i', 'Basic [redacted]', $text) ?? $text;

        return preg_replace('/Bearer\s+[A-Za-z0-9._-]+/i', 'Bearer [redacted]', $text) ?? $text;
    }

    private function getApiKey(): string
    {
        $key = $this->config['apiKey'] ?? ($_ENV['EASYPOST_API_KEY'] ?? getenv('EASYPOST_API_KEY'));
        if (! is_string($key) || $key === '') {
            throw new RuntimeException('EASYPOST_API_KEY is not set. Shipping label and tracking calls will fail.');
        }

        return $key;
    }

    private function getApiUrl(): string
    {
        $raw = $this->config['apiUrl'] ?? ($_ENV['EASYPOST_API_URL'] ?? getenv('EASYPOST_API_URL'));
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
        $headers = [
            'Authorization' => 'Basic '.base64_encode($apiKey.':'),
            'Accept' => 'application/json',
        ];
        $options = [
            'http_errors' => false,
            'headers' => $headers,
        ];
        if ($body !== null) {
            $options['headers']['Content-Type'] = 'application/json';
            $options['body'] = json_encode($body, JSON_THROW_ON_ERROR);
        }

        try {
            $response = $this->http->request($method, $url, $options);
        } catch (Throwable $error) {
            throw new RuntimeException('EasyPost request failed: '.self::sanitize($error), 0, $error);
        }

        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        if ($status < 200 || $status >= 300) {
            $safe = self::sanitize($text !== '' ? $text : 'HTTP '.$status);
            throw new RuntimeException("EasyPost API error ({$status}): {$safe}");
        }

        if ($text === '') {
            return [];
        }

        try {
            $decoded = json_decode($text, true, 512, JSON_THROW_ON_ERROR);
        } catch (Throwable $error) {
            throw new RuntimeException('EasyPost returned invalid JSON: '.self::sanitize($error), 0, $error);
        }

        return is_array($decoded) ? $decoded : [];
    }

    /**
     * @param  array<string,mixed>  $address
     * @return array<string,mixed>
     */
    private function toEasyPostAddress(array $address): array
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

    private static function round4(float $value): float
    {
        return round($value * 1e4) / 1e4;
    }

    private static function toInches(float $value, string $unit): float
    {
        return match ($unit) {
            'in' => self::round4($value),
            'cm' => self::round4($value / self::CM_PER_IN),
            default => throw new RuntimeException("Unsupported distanceUnit \"{$unit}\"; expected \"in\" or \"cm\"."),
        };
    }

    private static function toOunces(float $value, string $unit): float
    {
        return match ($unit) {
            'oz' => self::round4($value),
            'lb' => self::round4($value * self::OZ_PER_LB),
            'g' => self::round4($value / self::G_PER_OZ),
            'kg' => self::round4(($value * 1000.0) / self::G_PER_OZ),
            default => throw new RuntimeException("Unsupported massUnit \"{$unit}\"; expected \"lb\", \"oz\", \"kg\", or \"g\"."),
        };
    }

    /**
     * @param  array<string,mixed>  $parcel
     * @return array{length:float,width:float,height:float,weight:float}
     */
    private function toEasyPostParcel(array $parcel): array
    {
        $distanceUnit = is_string($parcel['distanceUnit'] ?? null) ? $parcel['distanceUnit'] : 'in';
        $massUnit = is_string($parcel['massUnit'] ?? null) ? $parcel['massUnit'] : 'lb';

        return [
            'length' => self::toInches(is_numeric($parcel['length'] ?? null) ? (float) $parcel['length'] : 0.0, $distanceUnit),
            'width' => self::toInches(is_numeric($parcel['width'] ?? null) ? (float) $parcel['width'] : 0.0, $distanceUnit),
            'height' => self::toInches(is_numeric($parcel['height'] ?? null) ? (float) $parcel['height'] : 0.0, $distanceUnit),
            'weight' => self::toOunces(is_numeric($parcel['weight'] ?? null) ? (float) $parcel['weight'] : 0.0, $massUnit),
        ];
    }

    private static function toTrackingStatus(?string $status): string
    {
        return match (strtolower($status ?? '')) {
            'pre_transit' => 'pre_transit',
            'in_transit' => 'in_transit',
            'out_for_delivery' => 'out_for_delivery',
            'delivered' => 'delivered',
            'available_for_pickup' => 'available_for_pickup',
            'return_to_sender' => 'return_to_sender',
            'failure', 'cancelled', 'error' => 'failure',
            default => 'unknown',
        };
    }

    /**
     * @param  array<string,mixed>  $rate
     * @return array<string,mixed>
     */
    private function toShippingRate(array $rate): array
    {
        $out = [
            'carrier' => strtolower(is_string($rate['carrier'] ?? null) ? $rate['carrier'] : ''),
            'service' => is_string($rate['service'] ?? null) ? $rate['service'] : '',
            'amount' => [
                'amount' => is_string($rate['rate'] ?? null) ? $rate['rate'] : '',
                'currency' => is_string($rate['currency'] ?? null) ? $rate['currency'] : '',
            ],
        ];

        $businessDays = is_int($rate['delivery_days'] ?? null)
            ? $rate['delivery_days']
            : (is_int($rate['est_delivery_days'] ?? null) ? $rate['est_delivery_days'] : null);
        $latest = is_string($rate['delivery_date'] ?? null) && $rate['delivery_date'] !== ''
            ? self::toIsoTimestamp($rate['delivery_date'])
            : null;
        if ($businessDays !== null || $latest !== null) {
            $estimate = [];
            if ($businessDays !== null) {
                $estimate['businessDays'] = $businessDays;
            }
            if ($latest !== null) {
                $estimate['latest'] = $latest;
            }
            $out['deliveryEstimate'] = $estimate;
        }
        $out['rateId'] = is_string($rate['id'] ?? null) ? $rate['id'] : '';

        return $out;
    }

    /**
     * @param  array<string,mixed>  $tracker
     * @return array<string,mixed>
     */
    private function toTrackingStatusValue(array $tracker): array
    {
        $details = is_array($tracker['tracking_details'] ?? null) ? $tracker['tracking_details'] : [];
        $events = [];
        foreach ($details as $detail) {
            if (! is_array($detail)) {
                continue;
            }
            $loc = is_array($detail['tracking_location'] ?? null) ? $detail['tracking_location'] : [];
            $parts = [];
            foreach (['city', 'state', 'country'] as $k) {
                if (is_string($loc[$k] ?? null) && $loc[$k] !== '') {
                    $parts[] = $loc[$k];
                }
            }
            $event = [
                'timestamp' => is_string($detail['datetime'] ?? null) && $detail['datetime'] !== ''
                    ? self::toIsoTimestamp($detail['datetime'])
                    : '1970-01-01T00:00:00.000Z',
                'status' => self::toTrackingStatus(is_string($detail['status'] ?? null) ? $detail['status'] : null),
                'description' => is_string($detail['message'] ?? null) ? $detail['message'] : '',
            ];
            if ($parts !== []) {
                $event['location'] = implode(', ', $parts);
            }
            $events[] = $event;
        }

        $out = [
            'carrier' => strtolower(is_string($tracker['carrier'] ?? null) ? $tracker['carrier'] : ''),
            'trackingNumber' => is_string($tracker['tracking_code'] ?? null) ? $tracker['tracking_code'] : '',
            'status' => self::toTrackingStatus(is_string($tracker['status'] ?? null) ? $tracker['status'] : null),
            'events' => $events,
        ];
        if (is_string($tracker['est_delivery_date'] ?? null) && $tracker['est_delivery_date'] !== '') {
            $out['estimatedDelivery'] = ['latest' => self::toIsoTimestamp($tracker['est_delivery_date'])];
        }

        return $out;
    }

    private static function toIsoTimestamp(string $value): string
    {
        $dt = new \DateTimeImmutable($value);

        return $dt->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }
}
