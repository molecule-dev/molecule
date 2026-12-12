<?php

declare(strict_types=1);

namespace Molecule\Core;

use Closure;

/**
 * @phpstan-type LifecycleCheck array{name:string,check:callable():mixed,timeoutMs?:int,critical?:bool,description?:string}
 * @phpstan-type LifecycleCheckReport array{name:string,ok:bool,critical:bool,durationMs:int,detail?:string,timedOut?:bool}
 * @phpstan-type WarmupStep array{name:string,run:callable():mixed,timeoutMs?:int}
 * @phpstan-type WarmupStepReport array{name:string,ok:bool,durationMs:int,error?:string,timedOut?:bool}
 * @phpstan-type WarmupReport array{ok:bool,durationMs:int,steps:list<WarmupStepReport>}
 * @phpstan-type DrainHook array{name:string,run:callable(?string):mixed,order?:int,timeoutMs?:int}
 * @phpstan-type DrainHookReport array{name:string,ok:bool,durationMs:int,error?:string,timedOut?:bool}
 * @phpstan-type ReadinessReport array{ready:bool,state:string,draining:bool,warm:bool,inFlightRequests:int,checks:list<LifecycleCheckReport>}
 * @phpstan-type LivenessReport array{live:bool,state:string,uptimeMs:int,checks:list<LifecycleCheckReport>}
 * @phpstan-type ShutdownHook array{name:string,run:callable():mixed,order?:int,timeoutMs?:int}
 * @phpstan-type ShutdownHookReport array{name:string,ok:bool,durationMs:int,error?:string,timedOut?:bool}
 * @phpstan-type ShutdownReport array{state:string,reason?:string,durationMs:int,inFlightAtStart:int,hooks:list<ShutdownHookReport>}
 */
interface ProcessLifecycleProvider
{
    public function state(): string;

    public function markReady(): void;

    public function isDraining(): bool;

    public function startDraining(?string $reason = null): void;

    /** @return Closure():void */
    public function beginRequest(): Closure;

    public function inFlightRequests(): int;

    public function waitForRequestsToDrain(int $timeoutMs): bool;

    /**
     * @param  LifecycleCheck  $check
     * @return Closure():void
     */
    public function registerReadinessCheck(array $check): Closure;

    /**
     * @param  LifecycleCheck  $check
     * @return Closure():void
     */
    public function registerLivenessCheck(array $check): Closure;

    /**
     * @param  ShutdownHook  $hook
     * @return Closure():void
     */
    public function registerShutdownHook(array $hook): Closure;

    /**
     * @param  WarmupStep  $step
     * @return Closure():void
     */
    public function registerWarmupStep(array $step): Closure;

    /** @return WarmupReport */
    public function runWarmup(): array;

    public function isWarm(): bool;

    /**
     * @param  DrainHook  $hook
     * @return Closure():void
     */
    public function registerDrainHook(array $hook): Closure;

    /** @return list<DrainHookReport> */
    public function runDrainHooks(?string $reason = null): array;

    /** @return ReadinessReport */
    public function isReady(): array;

    /** @return LivenessReport */
    public function isLive(): array;

    /** @return ShutdownReport */
    public function runShutdownHooks(?string $reason = null): array;
}
