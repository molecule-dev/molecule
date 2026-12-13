<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Weather extends Service
{
    protected function category(): string
    {
        return 'weather';
    }

    protected function missing(): string
    {
        return "Weather provider not configured. Bond one first using bond('weather', provider).";
    }

    public function getCurrent(mixed $location): mixed
    {
        return $this->forward('getCurrent', $location);
    }

    public function getForecast(mixed $location, mixed $days = null): mixed
    {
        return $this->forward('getForecast', $location, $days);
    }

    public function getHourly(mixed $location, mixed $hours = null): mixed
    {
        return $this->forward('getHourly', $location, $hours);
    }
}
