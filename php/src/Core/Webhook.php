<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Webhook extends Service
{
    protected function category(): string
    {
        return 'webhook';
    }

    protected function missing(): string
    {
        return "Webhook provider not configured. Bond one first using bond('webhook', provider).";
    }

    public function register(mixed $url, mixed $events, mixed $options = null): mixed
    {
        return $this->forward('register', $url, $events, $options);
    }

    public function unregister(mixed $webhookId): mixed
    {
        return $this->forward('unregister', $webhookId);
    }

    public function dispatch(mixed $event, mixed $payload): mixed
    {
        return $this->forward('dispatch', $event, $payload);
    }

    public function list(): mixed
    {
        return $this->forward('list');
    }

    public function getDeliveryLog(mixed $webhookId, mixed $options = null): mixed
    {
        return $this->forward('getDeliveryLog', $webhookId, $options);
    }

    public function retry(mixed $deliveryId): mixed
    {
        return $this->forward('retry', $deliveryId);
    }
}
