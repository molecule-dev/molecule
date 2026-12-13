<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;
use RuntimeException;
use Throwable;

final readonly class PushNotifications
{
    private const string TYPE = 'push-notifications';

    public function __construct(private Bonds $bonds) {}

    private function invoke(object $provider, string $method, mixed ...$args): mixed
    {
        $call = [$provider, $method];
        if (! is_callable($call)) {
            throw new RuntimeException("Provider does not implement $method");
        }

        return $call(...$args);
    }

    public function setProvider(object $provider): void
    {
        $this->bonds->bond(self::TYPE, $provider);
    }

    public function getProvider(): ?object
    {
        return $this->bonds->get(self::TYPE);
    }

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded(self::TYPE);
    }

    public function requireProvider(): object
    {
        return $this->getProvider() ?? throw new RuntimeException('No push notification provider bonded. Call setProvider() with a PushNotificationProvider implementation (e.g. @molecule/api-push-notifications-web-push).');
    }

    public function setNativeProvider(string $platform, object $provider): void
    {
        $this->bonds->bond(self::TYPE, $platform, $provider);
    }

    public function getNativeProvider(string $platform): ?object
    {
        return $this->bonds->get(self::TYPE, $platform);
    }

    public function hasNativeProvider(string $platform): bool
    {
        return $this->bonds->isBonded(self::TYPE, $platform);
    }

    public function requireNativeProvider(string $platform): object
    {
        return $this->getNativeProvider($platform) ?? throw new RuntimeException("No native push notification provider bonded for platform '$platform'. Call setNativeProvider('$platform', provider) (e.g. @molecule/api-push-notifications-fcm).");
    }

    public function configure(mixed $config = null): void
    {
        $this->invoke($this->requireProvider(), 'configure', $config);
    }

    public function send(mixed $subscription, mixed $payload, mixed $options = null): mixed
    {
        return $this->invoke($this->requireProvider(), 'send', $subscription, $payload, $options);
    }

    public function sendMany(mixed $subscriptions, mixed $payload, mixed $options = null): mixed
    {
        return $this->invoke($this->requireProvider(), 'sendMany', $subscriptions, $payload, $options);
    }

    public function generateVapidKeys(): mixed
    {
        return $this->invoke($this->requireProvider(), 'generateVapidKeys');
    }

    public function getPublicKey(): ?string
    {
        return $this->invoke($this->requireProvider(), 'getPublicKey');
    }

    public function fetchPublicKey(): ?string
    {
        $provider = $this->requireProvider();

        return is_callable([$provider, 'fetchPublicKey']) ? $provider->fetchPublicKey() : $this->invoke($provider, 'getPublicKey');
    }

    private static function web(mixed $s): bool
    {
        return is_array($s) && is_string($s['endpoint'] ?? null) && $s['endpoint'] !== '' && is_string($s['keys']['p256dh'] ?? null) && is_string($s['keys']['auth'] ?? null);
    }

    public static function extractNativeToken(mixed $subscription): ?string
    {
        foreach (is_array($subscription) ? [$subscription['registrationId'] ?? null, $subscription['token'] ?? null] : [$subscription] as $token) {
            if (is_string($token) && trim($token) !== '') {
                return trim($token);
            }
        }

        return null;
    }

    /** @param array<string,mixed> $target */
    public static function resolveDevicePlatform(array $target): string
    {
        $platform = strtolower($target['pushPlatform'] ?? '');
        if (in_array($platform, ['web', 'apn', 'fcm'], true)) {
            return $platform;
        }
        $s = $target['pushSubscription'] ?? null;
        if (! is_array($s) || self::web($s)) {
            return 'web';
        }
        if (is_string($s['registrationType'] ?? null) && strtoupper($s['registrationType']) === 'FCM') {
            return 'fcm';
        }

        return is_string($s['registrationId'] ?? null) ? 'apn' : 'web';
    }

    /** @param array<string,mixed> $target */
    public function sendToDevice(array $target, mixed $payload, mixed $options = null): mixed
    {
        $platform = self::resolveDevicePlatform($target);
        $s = $target['pushSubscription'] ?? null;
        if ($platform === 'web') {
            if (! self::web($s)) {
                throw new RuntimeException('Invalid Web Push subscription: expected { endpoint, keys: { p256dh, auth } }.');
            }

            return $this->send($s, $payload, $options);
        }
        $token = self::extractNativeToken($s) ?? throw new RuntimeException('Invalid '.strtoupper($platform).' push subscription: expected a non-empty registrationId or token string.');

        return $this->invoke($this->requireNativeProvider($platform), 'send', $token, $payload, $options);
    }

    /** @param list<array<string,mixed>> $targets
     * @return list<array<string,mixed>> */
    public function sendToDevices(array $targets, mixed $payload, mixed $options = null): array
    {
        $results = [];
        foreach ($targets as $target) {
            $platform = self::resolveDevicePlatform($target);
            try {
                $result = $this->sendToDevice($target, $payload, $options);
                $results[] = compact('target', 'platform', 'result');
            } catch (Throwable $error) {
                $results[] = compact('target', 'platform', 'error');
            }
        }

        return $results;
    }
}
