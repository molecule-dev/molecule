<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;
use Throwable;

final readonly class ErrorTracking
{
    public function __construct(private Bonds $registry) {}

    public function setProvider(object $provider): void
    {
        $this->registry->bond('error-tracking', $provider);
    }

    public function getOptionalProvider(): ?object
    {
        return $this->registry->get('error-tracking');
    }

    public function hasProvider(): bool
    {
        return $this->registry->isBonded('error-tracking');
    }

    public function getProvider(): object
    {
        return $this->getOptionalProvider() ?? throw new \LogicException("Error tracking provider not configured. Bond one first using bond('error-tracking', provider).");
    }

    private function invoke(string $method, mixed ...$args): mixed
    {
        $provider = $this->getOptionalProvider();
        if (! $provider || ! is_callable([$provider, $method])) {
            return $method === 'flush' ? true : null;
        }
        try {
            return $provider->$method(...$args);
        } catch (Throwable $error) {
            $reason = match ($method) {
                'setUser' => 'user scoping was not applied','flush' => 'buffered reports may be lost',default => 'the report was not delivered'
            };
            $this->registry->getLogger()->warn("error-tracking: $method failed — $reason", ['error' => $error]);

            return $method === 'flush' ? false : null;
        }
    }

    /** @param array<string,mixed> $context */
    public function captureException(mixed $error, array $context = []): ?string
    {
        return $this->invoke('captureException', $error, $context);
    }

    /** @param array<string,mixed> $context */
    public function captureMessage(string $message, string $level = 'info', array $context = []): ?string
    {
        return $this->invoke('captureMessage', $message, $level, $context);
    }

    /** @param array<string,mixed>|null $user */
    public function setUser(?array $user): void
    {
        $this->invoke('setUser', $user);
    }

    public function flush(?int $timeoutMs = null): bool
    {
        return $this->invoke('flush', $timeoutMs);
    }
}
