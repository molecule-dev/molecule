<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Travel extends Service
{
    protected function category(): string
    {
        return 'travel';
    }

    protected function missing(): string
    {
        return "Travel provider not configured. Bond one first using bond('travel', provider).";
    }

    public function searchTripOptions(mixed $options): mixed
    {
        return $this->forward('searchTripOptions', $options);
    }

    public function searchActivities(mixed $options): mixed
    {
        return $this->forward('searchActivities', $options);
    }

    public function searchCars(mixed $options): mixed
    {
        return $this->forward('searchCars', $options);
    }
}
