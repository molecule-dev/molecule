<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\Capture;
use Throwable;

final readonly class PushCapture extends Capture
{
    /** @param array<string,mixed>|null $config */
    public function configure(?array $config = null): void
    {
        if ($this->real) {
            $this->delegate('configure', $config);
        }
    }

    /** @param array<string,mixed> $subscription
     * @param array<string,mixed> $payload
     * @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function send(array $subscription, array $payload, ?array $options = null): array
    {
        $data = compact('subscription', 'payload');
        if ($options !== null) {
            $data['options'] = $options;
        }

        return $this->sendEvent('push', $subscription['endpoint'] ?? null, $payload['title'] ?? null, $data, 'send', [$subscription, $payload, $options], static fn () => ['statusCode' => 201, 'headers' => new \stdClass, 'body' => '']);
    }

    /** @param list<array<string,mixed>> $subscriptions
     * @param array<string,mixed> $payload
     * @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function sendMany(array $subscriptions, array $payload, ?array $options = null): array
    {
        $results = [];
        foreach ($subscriptions as $subscription) {
            try {
                $results[] = ['subscription' => $subscription, 'result' => $this->send($subscription, $payload, $options)];
            } catch (Throwable $error) {
                $results[] = compact('subscription', 'error');
            }
        }

        return $results;
    }

    public function getPublicKey(): ?string
    {
        return ($this->real ? $this->delegate('getPublicKey') : null) ?? env('VAPID_PUBLIC_KEY');
    }

    public function fetchPublicKey(): ?string
    {
        return is_callable([$this->real, 'fetchPublicKey']) ? $this->delegate('fetchPublicKey') : $this->getPublicKey();
    }

    /** @return array<string,string> */
    public function generateVapidKeys(): array
    {
        if ($this->real) {
            return $this->delegate('generateVapidKeys');
        }
        throw new \LogicException("api-push-capture (intercept-only mode) cannot generate VAPID keys — there is no real push transport behind it. Wrap a real provider instead (createPushCaptureProvider(realProvider)), or generate keys once with web-push's generateVapidKeys() and set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY.");
    }
}
