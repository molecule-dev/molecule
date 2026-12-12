<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Geolocation extends Service
{
    protected function category(): string
    {
        return 'geolocation';
    }

    protected function missing(): string
    {
        return "Geolocation provider not configured. Bond one first using bond('geolocation', provider).";
    }

    public function geocode(mixed $address): mixed
    {
        return $this->forward('geocode', $address);
    }

    public function reverseGeocode(mixed $lat, mixed $lng): mixed
    {
        return $this->forward('reverseGeocode', $lat, $lng);
    }

    public function distance(mixed $from, mixed $to, mixed $unit = null): mixed
    {
        return $this->forward('distance', $from, $to, $unit);
    }

    public function autocomplete(mixed $query, mixed $options = null): mixed
    {
        if (! is_callable([$this->getProvider(), 'autocomplete'])) {
            throw new \LogicException('The bonded geolocation provider does not support autocomplete.');
        }

        return $this->forward('autocomplete', $query, $options);
    }

    public function getTimezone(mixed $lat, mixed $lng): mixed
    {
        if (! is_callable([$this->getProvider(), 'getTimezone'])) {
            throw new \LogicException('The bonded geolocation provider does not support timezone lookups.');
        }

        return $this->forward('getTimezone', $lat, $lng);
    }
}
