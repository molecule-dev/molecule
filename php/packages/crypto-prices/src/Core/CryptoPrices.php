<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class CryptoPrices extends Service
{
    protected function category(): string
    {
        return 'crypto-prices';
    }

    protected function missing(): string
    {
        return "Crypto-prices provider not configured. Bond one first using bond('crypto-prices', provider).";
    }

    public function listCoins(mixed $options = null): mixed
    {
        return $this->forward('listCoins', $options);
    }

    public function getPrice(mixed $id, mixed $vsCurrency = null): mixed
    {
        return $this->forward('getPrice', $id, $vsCurrency);
    }

    public function getHistorical(mixed $id, mixed $days, mixed $vsCurrency = null): mixed
    {
        return $this->forward('getHistorical', $id, $days, $vsCurrency);
    }

    public function listSupportedSymbols(): mixed
    {
        return $this->forward('listSupportedSymbols');
    }

    public function getMarketStats(mixed $id, mixed $vsCurrency = null): mixed
    {
        return $this->forward('getMarketStats', $id, $vsCurrency);
    }
}
