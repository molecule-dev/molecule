<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class FxRates extends Service
{
    protected function category(): string
    {
        return 'fx-rates';
    }

    protected function missing(): string
    {
        return 'FX-rates provider not configured. Call setProvider() first.';
    }

    public function getRate(mixed $from, mixed $to, mixed $options = null): mixed
    {
        return $this->forward('getRate', $from, $to, $options);
    }

    public function getDailyRates(mixed $options = null): mixed
    {
        return $this->forward('getDailyRates', $options);
    }

    public function convert(mixed $amountMinor, mixed $from, mixed $to, mixed $options = null): mixed
    {
        return $this->forward('convert', $amountMinor, $from, $to, $options);
    }

    public function listSupportedCurrencies(): mixed
    {
        return $this->forward('listSupportedCurrencies');
    }
}
