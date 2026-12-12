<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class EquityPrices extends Service
{
    protected function category(): string
    {
        return 'equity-prices';
    }

    protected function missing(): string
    {
        return 'Equity-prices provider not configured. Call setProvider() first.';
    }

    public function getQuote(mixed $symbol): mixed
    {
        return $this->forward('getQuote', $symbol);
    }

    public function getHistorical(mixed $symbol, mixed $range): mixed
    {
        return $this->forward('getHistorical', $symbol, $range);
    }

    public function getFundamentals(mixed $symbol): mixed
    {
        return $this->forward('getFundamentals', $symbol);
    }

    public function searchSymbol(mixed $query): mixed
    {
        return $this->forward('searchSymbol', $query);
    }

    public function listSupportedExchanges(): mixed
    {
        return $this->forward('listSupportedExchanges');
    }
}
