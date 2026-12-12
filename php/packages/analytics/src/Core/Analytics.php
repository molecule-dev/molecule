<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;
use Molecule\Bonds;
use Throwable;

final class Analytics
{
    /** @var array<string,float> */
    private array $seen = [];

    public function __construct(private readonly Bonds $registry) {}

    public function hasProvider(): bool
    {
        return $this->registry->isBonded('analytics');
    }

    public function setProvider(object $provider): void
    {
        $this->registry->bond('analytics', $provider);
    }

    public function getProvider(): object
    {
        return $this->registry->get('analytics') ?? throw new LogicException('Analytics provider not configured. Call setProvider() first.');
    }

    /** @param array<string,mixed> $payload */
    private function dispatch(string $method, array $payload): void
    {
        $call = [$this->getProvider(), $method];
        if (! is_callable($call)) {
            throw new LogicException("Analytics provider does not support $method().");
        }
        $call($payload);
    }

    /** @param array<string,mixed> $user */
    public function identify(array $user): void
    {
        $this->dispatch('identify', $user);
    }

    /** @param array<string,mixed> $event */
    public function track(array $event): void
    {
        $this->dispatch('track', $event);
    }

    /** @param array<string,mixed> $page */
    public function page(array $page): void
    {
        $this->dispatch('page', $page);
    }

    /** @param array<string,mixed> $traits */
    public function group(string $groupId, array $traits = []): void
    {
        $provider = $this->getProvider();
        if (! is_callable([$provider, 'group'])) {
            throw new LogicException('Analytics provider does not support group().');
        }
        $provider->group($groupId, $traits);
    }

    public function reset(): void
    {
        $provider = $this->getProvider();
        if (is_callable([$provider, 'reset'])) {
            $provider->reset();
        }
    }

    public function flush(): void
    {
        $provider = $this->getProvider();
        if (is_callable([$provider, 'flush'])) {
            $provider->flush();
        }
    }

    public function resetBondFailureThrottleForTests(): void
    {
        $this->seen = [];
    }

    /** @param array{bond:string,operation:string,error?:mixed,detail?:string} $args */
    public function trackBondFailure(array $args): void
    {
        if (! $this->hasProvider()) {
            return;
        }
        try {
            $error = $args['error'] ?? null;
            $errorName = match (true) {
                $error instanceof Throwable => (new \ReflectionClass($error))->getShortName(),
                is_string($error) && $error !== '' => 'string',
                default => (is_array($error) ? ($error['name'] ?? null) : ($error->name ?? null)),
            };
            if (! is_string($errorName) || $errorName === '') {
                $errorName = 'unknown';
            }
            $bond = $args['bond'];
            $operation = $args['operation'];
            $key = "$bond|$operation|$errorName";
            $now = microtime(true);
            if (isset($this->seen[$key]) && $now - $this->seen[$key] < 30) {
                return;
            }
            if (count($this->seen) >= 5000) {
                $this->seen = array_filter($this->seen, static fn (float $time): bool => $time > $now - 30);
                while (count($this->seen) >= 5000) {
                    array_shift($this->seen);
                }
            }
            $this->seen[$key] = $now;
            $properties = compact('bond', 'operation', 'errorName');
            $message = match (true) {
                $error === null => '',
                $error instanceof Throwable => $error->getMessage(),
                is_string($error) => $error,
                default => json_encode($error, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) ?: '[unserializable thrown value]',
            };
            foreach (['message' => $message, 'detail' => $args['detail'] ?? ''] as $name => $value) {
                if ($value !== '') {
                    $properties[$name] = mb_substr($value, 0, 500);
                }
            }
            $this->track(['name' => 'bond.failure', 'properties' => $properties]);
        } catch (Throwable) {
            // Reporting a failed provider must preserve the original exception.
        }
    }
}
