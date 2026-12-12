<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Shipping extends Service
{
    protected function category(): string
    {
        return 'shipping';
    }

    protected function missing(): string
    {
        return "Shipping provider not configured. Bond one first using bond('shipping', provider).";
    }

    public function listSupportedCarriers(): mixed
    {
        return $this->forward('listSupportedCarriers');
    }

    public function createShipment(mixed $shipment): mixed
    {
        return $this->forward('createShipment', $shipment);
    }

    public function getRates(mixed $shipment): mixed
    {
        return $this->forward('getRates', $shipment);
    }

    public function createLabel(mixed $shipmentId, mixed $rate): mixed
    {
        return $this->forward('createLabel', $shipmentId, $rate);
    }

    public function voidLabel(mixed $labelId): mixed
    {
        return $this->forward('voidLabel', $labelId);
    }

    public function trackPackage(mixed $carrier, mixed $trackingNumber): mixed
    {
        return $this->forward('trackPackage', $carrier, $trackingNumber);
    }
}
