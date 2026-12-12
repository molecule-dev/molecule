<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\HostedService;
use Molecule\Core\HostedServiceError;
use Molecule\Core\OsmClient;

final readonly class HostedGeolocation extends OsmClient
{
    public string $name;

    private HostedService $service;

    private const HINTS = [
        401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:maps" scope, and not revoked.',
        402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond another geocoding provider.",
        413 => 'Addresses are limited to 300 characters.',
        429 => 'Too many requests for this project right now. Slow down and retry.',
        503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.',
    ];

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], ClientInterface $http = new Client)
    {
        parent::__construct($config, $http);
        $this->name = 'molecule';
        $this->service = new HostedService($config, $http);
    }

    /** @return array<mixed> */
    public function geocode(mixed $address): array
    {
        if (! is_string($address) || trim($address) === '') {
            throw new HostedServiceError('The address must be non-empty text.', 400, 'hostedServices.error.invalidInput');
        }
        $size = intdiv(strlen(mb_convert_encoding($address, 'UTF-16LE', 'UTF-8')), 2);
        if ($size > 300) {
            throw new HostedServiceError("The address is $size characters. ".self::HINTS[413], 413, 'hostedServices.error.inputTooLarge');
        }

        return $this->service->post('geocoding/geocode', compact('address'), self::HINTS);
    }

    /** @return array<mixed> */
    public function reverseGeocode(float $lat, float $lng): array
    {
        foreach (['lat' => 90, 'lng' => 180] as $key => $max) {
            $value = $key === 'lat' ? $lat : $lng;
            if (! is_finite($value) || abs($value) > $max) {
                throw new HostedServiceError('"'.$key."\" must be a number between -$max and $max.", 400, 'hostedServices.error.invalidInput');
            }
        }

        return $this->service->post('geocoding/reverse', compact('lat', 'lng'), self::HINTS);
    }
}
