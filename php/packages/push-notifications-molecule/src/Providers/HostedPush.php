<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\HostedService;
use Molecule\Core\HostedServiceError;
use Throwable;

final class HostedPush
{
    private ?string $cached = null;

    private readonly HostedService $service;

    private const array HINTS = [
        400 => 'The subscription or payload was refused — check that `keys.p256dh`/`keys.auth` are the exact base64url values pushManager.subscribe() returned and that the endpoint URL is unchanged.',
        401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:push-notifications" scope, and not revoked.',
        402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond another push provider.",
        413 => 'The serialized payload is too large (the limit is 3072 characters of JSON).',
        429 => 'Too many requests for this project right now. Slow down and retry.',
        503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.',
    ];

    /** @param array<string,mixed> $config */
    public function __construct(#[\SensitiveParameter] array $config = [], ClientInterface $client = new Client)
    {
        $this->service = new HostedService($config, $client);
    }

    /** The hosted service owns the VAPID key.
     * @param array<string,mixed>|null $config */
    public function configure(?array $config = null): void {}

    public function getPublicKey(): ?string
    {
        return $this->cached;
    }

    public function fetchPublicKey(): string
    {
        return $this->cached ??= $this->service->post('push/vapid-key', new \stdClass, self::HINTS)['publicKey'];
    }

    public function generateVapidKeys(): never
    {
        $this->invalid("generateVapidKeys() is a self-hosted concern: the hosted service signs sends with molecule.dev's VAPID identity. Use @molecule/api-push-notifications-web-push to serve your own keys.");
    }

    private function invalid(string $message, int $status = 400): never
    {
        throw new HostedServiceError($message, $status, $status === 400 ? 'hostedServices.error.invalidInput' : 'hostedServices.error.inputTooLarge');
    }

    private function length(string $s): int
    {
        return intdiv(strlen(mb_convert_encoding($s, 'UTF-16LE', 'UTF-8')), 2);
    }

    /** @param array<string,mixed> $subscription
     * @param array<string,mixed> $payload
     * @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function send(array $subscription, array $payload, ?array $options = null): array
    {
        if (! is_string($subscription['endpoint'] ?? null) || $subscription['endpoint'] === '') {
            $this->invalid('The subscription needs an "endpoint" URL string (from pushManager.subscribe()).');
        }
        $size = $this->length($subscription['endpoint']);
        if ($size > 2048) {
            $this->invalid("The subscription endpoint is $size characters; the limit is 2048.", 413);
        }
        $keys = $subscription['keys'] ?? [];
        foreach (['p256dh', 'auth'] as $key) {
            if (! is_string($keys[$key] ?? null) || $keys[$key] === '') {
                $this->invalid('The subscription needs "keys.p256dh" and "keys.auth" (the base64url values pushManager.subscribe() returned).');
            }
        }
        if (max($this->length($keys['p256dh']), $this->length($keys['auth'])) > 512) {
            $this->invalid('The subscription keys are too long; the limit is 512 characters each.', 413);
        }
        if (! is_string($payload['title'] ?? null) || $payload['title'] === '') {
            $this->invalid('The payload needs a non-empty "title" string.');
        }
        $size = $this->length(json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR | JSON_UNESCAPED_LINE_TERMINATORS));
        if ($size > 3072) {
            $this->invalid("The payload is $size characters serialized; the limit is 3072 (the Web Push protocol caps the encrypted payload at 4096 bytes).", 413);
        }
        $data = compact('subscription', 'payload');
        if ($options !== null) {
            $data['options'] = (object) $options;
        }
        $result = $this->service->post('push/send', $data, self::HINTS);
        $code = $result['statusCode'];
        if ($code < 200 || $code > 299) {
            throw new PushServiceError($code, $result['headers'] ?? [], $result['body'] ?? '');
        }

        return $result;
    }

    /** @param list<array<string,mixed>> $subscriptions
     * @param array<string,mixed> $payload
     * @param array<string,mixed>|null $options
     * @return list<array<string,mixed>> */
    public function sendMany(array $subscriptions, array $payload, ?array $options = null): array
    {
        $rows = [];
        foreach ($subscriptions as $subscription) {
            try {
                $result = $this->send($subscription, $payload, $options);
                $rows[] = compact('subscription', 'result');
            } catch (Throwable $error) {
                $rows[] = compact('subscription', 'error');
            }
        }

        return $rows;
    }
}
