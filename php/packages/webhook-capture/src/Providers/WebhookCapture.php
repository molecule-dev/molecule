<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\Capture;

final readonly class WebhookCapture extends Capture
{
    /** @param list<string> $events
     * @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function register(string $url, array $events, ?array $options = null): array
    {
        return $this->real ? $this->delegate('register', $url, $events, $options) : ['id' => self::id(), 'url' => $url, 'events' => $events, 'secret' => $options['secret'] ?? '', 'active' => true, 'createdAt' => self::time()];
    }

    public function unregister(string $webhookId): void
    {
        if ($this->real) {
            $this->delegate('unregister', $webhookId);
        }
    }

    /** @return array<string,mixed> */
    private static function delivery(string $webhookId, string $deliveryId): array
    {
        return compact('webhookId', 'deliveryId') + ['status' => 200, 'success' => true, 'duration' => 0];
    }

    /** @return list<array<string,mixed>> */
    public function dispatch(string $event, mixed $payload): array
    {
        return array_values($this->sendEvent('webhook', $event, "Webhook dispatch: $event", compact('event', 'payload'), 'dispatch', [$event, $payload], static fn ($id) => [self::delivery($id, self::id())]));
    }

    /** @return list<array<string,mixed>> */
    public function list(): array
    {
        return $this->real ? $this->delegate('list') : [];
    }

    /** @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function getDeliveryLog(string $webhookId, ?array $options = null): array
    {
        return $this->real ? $this->delegate('getDeliveryLog', $webhookId, $options) : [];
    }

    /** @return array<string,mixed> */
    public function retry(string $deliveryId): array
    {
        return $this->real ? $this->delegate('retry', $deliveryId) : self::delivery(self::id(), $deliveryId);
    }
}
