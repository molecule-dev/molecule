<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Hotels extends Service
{
    protected function category(): string
    {
        return 'hotels';
    }

    protected function missing(): string
    {
        return "Hotels provider not configured. Bond one first using bond('hotels', provider).";
    }

    public function searchHotels(mixed $criteria): mixed
    {
        return $this->forward('searchHotels', $criteria);
    }

    public function getHotelOffers(mixed $hotelId, mixed $criteria): mixed
    {
        return $this->forward('getHotelOffers', $hotelId, $criteria);
    }

    public function bookHotel(mixed $offerId, mixed $guestInfo): mixed
    {
        return $this->forward('bookHotel', $offerId, $guestInfo);
    }
}
