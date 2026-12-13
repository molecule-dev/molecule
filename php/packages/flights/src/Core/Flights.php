<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Flights extends Service
{
    protected function category(): string
    {
        return 'flights';
    }

    protected function missing(): string
    {
        return "Flights provider not configured. Bond one first using bond('flights', provider).";
    }

    public function searchFlights(mixed $options): mixed
    {
        return $this->forward('searchFlights', $options);
    }

    public function getOffer(mixed $offerId): mixed
    {
        return $this->forward('getOffer', $offerId);
    }

    public function priceOffer(mixed $offerId): mixed
    {
        return $this->forward('priceOffer', $offerId);
    }
}
