<?php

declare(strict_types=1);

namespace Molecule\Core;

use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Throwable;

final readonly class Notifications
{
    public function __construct(private Bonds $registry) {}

    public function setProvider(string $name, object $provider): void
    {
        $this->registry->bond('notifications', $name, $provider);
    }

    public function getProvider(string $name): ?object
    {
        return $this->registry->get('notifications', $name);
    }

    public function hasProvider(): bool
    {
        return (bool) $this->getAllProviders();
    }

    /** @return array<string,object> */
    public function getAllProviders(): array
    {
        return $this->registry->getAll('notifications');
    }

    /** @param array<string,mixed> $notification
     * @return list<array<string,mixed>> */
    public function notifyAll(array $notification): array
    {
        $providers = $this->getAllProviders();
        $logger = $this->registry->getLogger();
        if (! $providers) {
            $logger->warn('No notification providers configured. Notification not sent.');

            return [];
        }
        $sentAt = (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
        $results = [];
        foreach ($providers as $name => $provider) {
            try {
                $call = [$provider, 'send'];
                if (! is_callable($call)) {
                    throw new \LogicException('Invalid notification provider.');
                }
                $result = $call($notification);
                if (! $result['success']) {
                    $logger->warn("Notification channel '$name' failed: ".($result['error'] ?? 'undefined'));
                }
            } catch (Throwable $error) {
                $message = $error->getMessage();
                $logger->error("Notification channel '$name' threw: $message");
                $result = ['success' => false, 'error' => $message];
            }
            $results[] = [...$result, 'channel' => $name, 'sentAt' => $sentAt];
        }

        return $results;
    }
}
