<?php

declare(strict_types=1);

namespace Molecule\Core;

use Closure;
use LogicException;
use Molecule\Bonds;

/**
 * @phpstan-import-type LifecycleCheck from ProcessLifecycleProvider
 * @phpstan-import-type WarmupStep from ProcessLifecycleProvider
 * @phpstan-import-type WarmupReport from ProcessLifecycleProvider
 * @phpstan-import-type DrainHook from ProcessLifecycleProvider
 * @phpstan-import-type DrainHookReport from ProcessLifecycleProvider
 * @phpstan-import-type ReadinessReport from ProcessLifecycleProvider
 * @phpstan-import-type LivenessReport from ProcessLifecycleProvider
 * @phpstan-import-type ShutdownHook from ProcessLifecycleProvider
 * @phpstan-import-type ShutdownReport from ProcessLifecycleProvider
 */
final class ProcessLifecycle
{
    public const string BOND_TYPE = 'process-lifecycle';

    /** @var list<array{item:LifecycleCheck,cancelled:bool,unapply:?Closure}> */
    private array $readinessRegistrations = [];

    /** @var list<array{item:LifecycleCheck,cancelled:bool,unapply:?Closure}> */
    private array $livenessRegistrations = [];

    /** @var list<array{item:ShutdownHook,cancelled:bool,unapply:?Closure}> */
    private array $shutdownRegistrations = [];

    /** @var list<array{item:WarmupStep,cancelled:bool,unapply:?Closure}> */
    private array $warmupRegistrations = [];

    /** @var list<array{item:DrainHook,cancelled:bool,unapply:?Closure}> */
    private array $drainRegistrations = [];

    public function __construct(private readonly Bonds $bonds) {}

    public function setProvider(object $provider): void
    {
        $this->bonds->bond(self::BOND_TYPE, $provider);

        $this->applyRegistrations($provider, $this->readinessRegistrations, 'registerReadinessCheck');
        $this->applyRegistrations($provider, $this->livenessRegistrations, 'registerLivenessCheck');
        $this->applyRegistrations($provider, $this->shutdownRegistrations, 'registerShutdownHook');
        $this->applyRegistrations($provider, $this->warmupRegistrations, 'registerWarmupStep');
        $this->applyRegistrations($provider, $this->drainRegistrations, 'registerDrainHook');
    }

    public function getProvider(): object
    {
        $provider = $this->bonds->get(self::BOND_TYPE);
        if (! is_object($provider)) {
            throw new LogicException(
                'No process-lifecycle provider set. Bond one (e.g. @molecule/api-process-lifecycle-express) at startup.',
            );
        }

        return $provider;
    }

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded(self::BOND_TYPE);
    }

    public function resetRegistrationsForTests(): void
    {
        $this->readinessRegistrations = [];
        $this->livenessRegistrations = [];
        $this->shutdownRegistrations = [];
        $this->warmupRegistrations = [];
        $this->drainRegistrations = [];
    }

    /**
     * @param  LifecycleCheck  $check
     * @return Closure():void
     */
    public function registerReadinessCheck(array $check): Closure
    {
        return $this->addRegistration($this->readinessRegistrations, $check, 'registerReadinessCheck');
    }

    /**
     * @param  LifecycleCheck  $check
     * @return Closure():void
     */
    public function registerLivenessCheck(array $check): Closure
    {
        return $this->addRegistration($this->livenessRegistrations, $check, 'registerLivenessCheck');
    }

    /**
     * @param  ShutdownHook  $hook
     * @return Closure():void
     */
    public function registerShutdownHook(array $hook): Closure
    {
        return $this->addRegistration($this->shutdownRegistrations, $hook, 'registerShutdownHook');
    }

    /**
     * @param  WarmupStep  $step
     * @return Closure():void
     */
    public function registerWarmupStep(array $step): Closure
    {
        return $this->addRegistration($this->warmupRegistrations, $step, 'registerWarmupStep');
    }

    /**
     * @param  DrainHook  $hook
     * @return Closure():void
     */
    public function registerDrainHook(array $hook): Closure
    {
        return $this->addRegistration($this->drainRegistrations, $hook, 'registerDrainHook');
    }

    /** @return ReadinessReport */
    public function isReady(): array
    {
        /** @var ReadinessReport */
        return $this->call('isReady');
    }

    /** @return LivenessReport */
    public function isLive(): array
    {
        /** @var LivenessReport */
        return $this->call('isLive');
    }

    public function isDraining(): bool
    {
        return (bool) $this->call('isDraining');
    }

    public function startDraining(?string $reason = null): void
    {
        if ($reason === null) {
            $this->call('startDraining');
        } else {
            $this->call('startDraining', $reason);
        }
    }

    /** @return Closure():void */
    public function beginRequest(): Closure
    {
        /** @var Closure():void */
        return $this->call('beginRequest');
    }

    public function inFlightRequests(): int
    {
        return (int) $this->call('inFlightRequests');
    }

    /** @return ShutdownReport */
    public function runShutdownHooks(?string $reason = null): array
    {
        /** @var ShutdownReport */
        return $reason === null ? $this->call('runShutdownHooks') : $this->call('runShutdownHooks', $reason);
    }

    /** @return WarmupReport */
    public function runWarmup(): array
    {
        /** @var WarmupReport */
        return $this->call('runWarmup');
    }

    public function isWarm(): bool
    {
        return (bool) $this->call('isWarm');
    }

    /** @return list<DrainHookReport> */
    public function runDrainHooks(?string $reason = null): array
    {
        /** @var list<DrainHookReport> */
        return $reason === null ? $this->call('runDrainHooks') : $this->call('runDrainHooks', $reason);
    }

    /**
     * @template T of array<string,mixed>
     *
     * @param  list<array{item:T,cancelled:bool,unapply:?Closure}>  $registrations
     */
    private function applyRegistrations(object $provider, array &$registrations, string $method): void
    {
        foreach ($registrations as $index => $registration) {
            if ($registration['cancelled']) {
                continue;
            }
            $registrations[$index]['unapply'] = $this->applyOne($provider, $method, $registration['item']);
        }
    }

    /**
     * @template T of array<string,mixed>
     *
     * @param  list<array{item:T,cancelled:bool,unapply:?Closure}>  $registrations
     * @param  T  $item
     * @return Closure():void
     */
    private function addRegistration(array &$registrations, array $item, string $method): Closure
    {
        $index = count($registrations);
        $registrations[$index] = [
            'item' => $item,
            'cancelled' => false,
            'unapply' => null,
        ];

        if ($this->hasProvider()) {
            $registrations[$index]['unapply'] = $this->applyOne($this->getProvider(), $method, $item);
        }

        return static function () use (&$registrations, $index): void {
            if (! isset($registrations[$index])) {
                return;
            }
            $registrations[$index]['cancelled'] = true;
            if ($registrations[$index]['unapply'] !== null) {
                ($registrations[$index]['unapply'])();
                $registrations[$index]['unapply'] = null;
            }
        };
    }

    /**
     * @param  array<string,mixed>  $item
     */
    private function applyOne(object $provider, string $method, array $item): ?Closure
    {
        $fn = [$provider, $method];
        if (! is_callable($fn)) {
            throw new LogicException("The selected process-lifecycle provider does not implement {$method}.");
        }
        $unapply = $fn($item);

        return is_callable($unapply) ? Closure::fromCallable($unapply) : null;
    }

    private function call(string $method, mixed ...$args): mixed
    {
        $fn = [$this->getProvider(), $method];
        if (! is_callable($fn)) {
            throw new LogicException("The selected process-lifecycle provider does not implement {$method}.");
        }

        return $fn(...$args);
    }
}
