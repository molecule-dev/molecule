<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Molecule\Core\ProcessLifecycleProvider;
use RuntimeException;
use stdClass;
use Throwable;

/**
 * @phpstan-import-type LifecycleCheck from ProcessLifecycleProvider
 * @phpstan-import-type LifecycleCheckReport from ProcessLifecycleProvider
 * @phpstan-import-type WarmupStep from ProcessLifecycleProvider
 * @phpstan-import-type WarmupReport from ProcessLifecycleProvider
 * @phpstan-import-type DrainHook from ProcessLifecycleProvider
 * @phpstan-import-type DrainHookReport from ProcessLifecycleProvider
 * @phpstan-import-type ReadinessReport from ProcessLifecycleProvider
 * @phpstan-import-type LivenessReport from ProcessLifecycleProvider
 * @phpstan-import-type ShutdownHook from ProcessLifecycleProvider
 * @phpstan-import-type ShutdownHookReport from ProcessLifecycleProvider
 * @phpstan-import-type ShutdownReport from ProcessLifecycleProvider
 */
final class ExpressProcessLifecycle implements ProcessLifecycleProvider
{
    private readonly int $defaultCheckTimeoutMs;

    private readonly int $defaultHookTimeoutMs;

    /** @var Closure():int */
    private readonly Closure $now;

    private readonly ?object $logger;

    /** @var (Closure(string,Throwable):void)|null */
    private readonly ?Closure $onHookError;

    private readonly int $startedAt;

    private readonly WarmupGate $warmupGate;

    private string $state = 'starting';

    private ?string $drainReason = null;

    private int $inFlight = 0;

    /** @var ShutdownReport|null */
    private ?array $shutdownReport = null;

    /** @var list<DrainHookReport>|null */
    private ?array $drainReport = null;

    /** @var array<string,array{token:stdClass,check:LifecycleCheck}> */
    private array $readinessChecks = [];

    /** @var array<string,array{token:stdClass,check:LifecycleCheck}> */
    private array $livenessChecks = [];

    /** @var array<string,array{token:stdClass,hook:ShutdownHook,sequence:int}> */
    private array $shutdownHooks = [];

    /** @var array<string,array{token:stdClass,hook:DrainHook,sequence:int}> */
    private array $drainHooks = [];

    private int $hookSequence = 0;

    private int $drainSequence = 0;

    /**
     * @param  array{
     *   defaultCheckTimeoutMs?:int,
     *   defaultHookTimeoutMs?:int,
     *   defaultWarmupStepTimeoutMs?:int,
     *   consecutiveReadyPasses?:int,
     *   now?:Closure():int,
     *   onHookError?:Closure(string,Throwable):void,
     *   logger?:object
     * }  $options
     */
    public function __construct(array $options = [])
    {
        $this->defaultCheckTimeoutMs = $options['defaultCheckTimeoutMs'] ?? 2_000;
        $this->defaultHookTimeoutMs = $options['defaultHookTimeoutMs'] ?? 10_000;
        $this->now = $options['now'] ?? static fn (): int => (int) floor(microtime(true) * 1000);
        $this->logger = $options['logger'] ?? null;
        $this->onHookError = $options['onHookError'] ?? null;
        $this->startedAt = ($this->now)();

        $gateOptions = ['now' => $this->now];
        if (isset($options['defaultWarmupStepTimeoutMs'])) {
            $gateOptions['timeoutMs'] = $options['defaultWarmupStepTimeoutMs'];
        }
        if (isset($options['consecutiveReadyPasses'])) {
            $gateOptions['consecutivePasses'] = $options['consecutiveReadyPasses'];
        }
        if ($this->logger !== null) {
            $gateOptions['logger'] = $this->logger;
        }
        $this->warmupGate = new WarmupGate($gateOptions);
    }

    public function state(): string
    {
        return $this->state;
    }

    public function markReady(): void
    {
        if ($this->state === 'starting') {
            $this->state = 'ready';
        }
        $this->warmupGate->run();
    }

    public function isDraining(): bool
    {
        return $this->state === 'draining' || $this->state === 'stopped';
    }

    public function startDraining(?string $reason = null): void
    {
        if ($this->state === 'stopped') {
            return;
        }
        if ($reason !== null) {
            $this->drainReason = $reason;
        }
        $this->state = 'draining';
    }

    /** @return Closure():void */
    public function beginRequest(): Closure
    {
        $this->inFlight += 1;
        $released = false;

        return function () use (&$released): void {
            if ($released) {
                return;
            }
            $released = true;
            $this->inFlight = max(0, $this->inFlight - 1);
        };
    }

    public function inFlightRequests(): int
    {
        return $this->inFlight;
    }

    public function waitForRequestsToDrain(int $timeoutMs): bool
    {
        if ($this->inFlight === 0) {
            return true;
        }
        $waitMs = max(0, $timeoutMs);
        if ($waitMs > 0) {
            usleep($waitMs * 1000);
        }

        return $this->inFlightRequests() === 0;
    }

    /**
     * @param  LifecycleCheck  $check
     * @return Closure():void
     */
    public function registerReadinessCheck(array $check): Closure
    {
        $name = $check['name'];
        $token = new stdClass;
        $this->readinessChecks[$name] = ['token' => $token, 'check' => $check];

        return function () use ($name, $token): void {
            if (($this->readinessChecks[$name]['token'] ?? null) === $token) {
                unset($this->readinessChecks[$name]);
            }
        };
    }

    /**
     * @param  LifecycleCheck  $check
     * @return Closure():void
     */
    public function registerLivenessCheck(array $check): Closure
    {
        $name = $check['name'];
        $token = new stdClass;
        $this->livenessChecks[$name] = ['token' => $token, 'check' => $check];

        return function () use ($name, $token): void {
            if (($this->livenessChecks[$name]['token'] ?? null) === $token) {
                unset($this->livenessChecks[$name]);
            }
        };
    }

    /**
     * @param  ShutdownHook  $hook
     * @return Closure():void
     */
    public function registerShutdownHook(array $hook): Closure
    {
        $name = $hook['name'];
        $token = new stdClass;
        $this->shutdownHooks[$name] = ['token' => $token, 'hook' => $hook, 'sequence' => $this->hookSequence++];

        return function () use ($name, $token): void {
            if (($this->shutdownHooks[$name]['token'] ?? null) === $token) {
                unset($this->shutdownHooks[$name]);
            }
        };
    }

    /**
     * @param  WarmupStep  $step
     * @return Closure():void
     */
    public function registerWarmupStep(array $step): Closure
    {
        return $this->warmupGate->registerStep($step);
    }

    /** @return WarmupReport */
    public function runWarmup(): array
    {
        return $this->warmupGate->run();
    }

    public function isWarm(): bool
    {
        return $this->warmupGate->isSettled();
    }

    /**
     * @param  DrainHook  $hook
     * @return Closure():void
     */
    public function registerDrainHook(array $hook): Closure
    {
        $name = $hook['name'];
        $token = new stdClass;
        $this->drainHooks[$name] = ['token' => $token, 'hook' => $hook, 'sequence' => $this->drainSequence++];

        return function () use ($name, $token): void {
            if (($this->drainHooks[$name]['token'] ?? null) === $token) {
                unset($this->drainHooks[$name]);
            }
        };
    }

    /** @return list<DrainHookReport> */
    public function runDrainHooks(?string $reason = null): array
    {
        if ($this->drainReport !== null) {
            return $this->drainReport;
        }

        $ordered = array_values($this->drainHooks);
        usort(
            $ordered,
            static fn (array $a, array $b): int => (($a['hook']['order'] ?? 0) <=> ($b['hook']['order'] ?? 0))
                ?: ($a['sequence'] <=> $b['sequence']),
        );

        $reports = [];
        foreach ($ordered as ['hook' => $hook]) {
            $hookStarted = ($this->now)();
            $timeoutMs = $hook['timeoutMs'] ?? $this->defaultHookTimeoutMs;
            try {
                ($hook['run'])($reason);
                $durationMs = ($this->now)() - $hookStarted;
                if ($timeoutMs > 0 && $durationMs > $timeoutMs) {
                    $reports[] = [
                        'name' => $hook['name'],
                        'ok' => false,
                        'durationMs' => $durationMs,
                        'error' => "timed out after {$timeoutMs}ms",
                        'timedOut' => true,
                    ];
                    $this->logError("Drain hook '{$hook['name']}' timed out after {$timeoutMs}ms.");
                    $this->notifyHookError($hook['name'], new RuntimeException("timed out after {$timeoutMs}ms"));
                } else {
                    $reports[] = [
                        'name' => $hook['name'],
                        'ok' => true,
                        'durationMs' => $durationMs,
                    ];
                }
            } catch (Throwable $error) {
                $reports[] = [
                    'name' => $hook['name'],
                    'ok' => false,
                    'durationMs' => ($this->now)() - $hookStarted,
                    'error' => $error->getMessage(),
                ];
                $this->logError("Drain hook '{$hook['name']}' failed.", ['error' => $error]);
                $this->notifyHookError($hook['name'], $error);
            }
        }

        $this->drainReport = $reports;

        return $reports;
    }

    /** @return ReadinessReport */
    public function isReady(): array
    {
        if ($this->state === 'draining' || $this->state === 'stopped') {
            return [
                'ready' => false,
                'state' => $this->state,
                'draining' => true,
                'warm' => $this->warmupGate->isSettled(),
                'inFlightRequests' => $this->inFlight,
                'checks' => [],
            ];
        }

        $checks = $this->runChecks($this->readinessChecks);
        $passing = $this->state === 'ready' && self::allCriticalPassed($checks);

        return [
            'ready' => $this->warmupGate->observe($passing),
            'state' => $this->state,
            'draining' => false,
            'warm' => $this->warmupGate->isSettled(),
            'inFlightRequests' => $this->inFlight,
            'checks' => $checks,
        ];
    }

    /** @return LivenessReport */
    public function isLive(): array
    {
        $checks = $this->runChecks($this->livenessChecks);

        return [
            'live' => $this->state !== 'stopped' && self::allCriticalPassed($checks),
            'state' => $this->state,
            'uptimeMs' => ($this->now)() - $this->startedAt,
            'checks' => $checks,
        ];
    }

    /** @return ShutdownReport */
    public function runShutdownHooks(?string $reason = null): array
    {
        if ($this->shutdownReport !== null) {
            return $this->shutdownReport;
        }

        $started = ($this->now)();
        $inFlightAtStart = $this->inFlight;
        if ($this->state !== 'stopped') {
            if ($reason !== null) {
                $this->drainReason = $reason;
            }
            $this->state = 'draining';
        }

        $ordered = array_values($this->shutdownHooks);
        usort(
            $ordered,
            static fn (array $a, array $b): int => (($a['hook']['order'] ?? 0) <=> ($b['hook']['order'] ?? 0))
                ?: ($a['sequence'] <=> $b['sequence']),
        );

        $reports = [];
        foreach ($ordered as ['hook' => $hook]) {
            $hookStarted = ($this->now)();
            $timeoutMs = $hook['timeoutMs'] ?? $this->defaultHookTimeoutMs;
            try {
                ($hook['run'])();
                $durationMs = ($this->now)() - $hookStarted;
                if ($timeoutMs > 0 && $durationMs > $timeoutMs) {
                    $reports[] = [
                        'name' => $hook['name'],
                        'ok' => false,
                        'durationMs' => $durationMs,
                        'error' => "timed out after {$timeoutMs}ms",
                        'timedOut' => true,
                    ];
                    $this->logError("Shutdown hook '{$hook['name']}' timed out after {$timeoutMs}ms.");
                    $this->notifyHookError($hook['name'], new RuntimeException("timed out after {$timeoutMs}ms"));
                } else {
                    $reports[] = [
                        'name' => $hook['name'],
                        'ok' => true,
                        'durationMs' => $durationMs,
                    ];
                }
            } catch (Throwable $error) {
                $reports[] = [
                    'name' => $hook['name'],
                    'ok' => false,
                    'durationMs' => ($this->now)() - $hookStarted,
                    'error' => $error->getMessage(),
                ];
                $this->logError("Shutdown hook '{$hook['name']}' failed.", ['error' => $error]);
                $this->notifyHookError($hook['name'], $error);
            }
        }

        $this->state = 'stopped';
        $report = [
            'state' => $this->state,
            'durationMs' => ($this->now)() - $started,
            'inFlightAtStart' => $inFlightAtStart,
            'hooks' => $reports,
        ];
        if ($this->drainReason !== null) {
            $report = [
                'state' => $this->state,
                'reason' => $this->drainReason,
                'durationMs' => $report['durationMs'],
                'inFlightAtStart' => $inFlightAtStart,
                'hooks' => $reports,
            ];
        }

        $this->shutdownReport = $report;

        return $report;
    }

    /**
     * @param  array<string,array{token:stdClass,check:LifecycleCheck}>  $checks
     * @return list<LifecycleCheckReport>
     */
    private function runChecks(array $checks): array
    {
        $reports = [];
        foreach ($checks as ['check' => $check]) {
            $reports[] = $this->runCheck($check);
        }

        return $reports;
    }

    /**
     * @param  LifecycleCheck  $check
     * @return LifecycleCheckReport
     */
    private function runCheck(array $check): array
    {
        $started = ($this->now)();
        $timeoutMs = $check['timeoutMs'] ?? $this->defaultCheckTimeoutMs;
        $critical = $check['critical'] ?? true;

        try {
            $outcome = ($check['check'])();
            $durationMs = ($this->now)() - $started;
            if ($timeoutMs > 0 && $durationMs > $timeoutMs) {
                return [
                    'name' => $check['name'],
                    'ok' => false,
                    'critical' => $critical,
                    'durationMs' => $durationMs,
                    'detail' => "timed out after {$timeoutMs}ms",
                    'timedOut' => true,
                ];
            }
            $normalized = self::normalizeOutcome($outcome);
            $report = [
                'name' => $check['name'],
                'ok' => $normalized['ok'],
                'critical' => $critical,
                'durationMs' => $durationMs,
            ];
            if (array_key_exists('detail', $normalized)) {
                $report['detail'] = $normalized['detail'];
            }

            return $report;
        } catch (Throwable $error) {
            return [
                'name' => $check['name'],
                'ok' => false,
                'critical' => $critical,
                'durationMs' => ($this->now)() - $started,
                'detail' => $error->getMessage(),
            ];
        }
    }

    /** @return array{ok:bool,detail?:string} */
    private static function normalizeOutcome(mixed $outcome): array
    {
        if ($outcome === false) {
            return ['ok' => false];
        }
        if (is_array($outcome) && array_key_exists('ok', $outcome)) {
            $result = ['ok' => $outcome['ok'] === true];
            if (isset($outcome['detail']) && is_string($outcome['detail'])) {
                $result['detail'] = $outcome['detail'];
            }

            return $result;
        }

        return ['ok' => true];
    }

    /** @param list<LifecycleCheckReport> $reports */
    private static function allCriticalPassed(array $reports): bool
    {
        return array_all($reports, static fn (array $report): bool => $report['ok'] || ! $report['critical']);
    }

    /** @param array<string,mixed> $context */
    private function logError(string $message, array $context = []): void
    {
        if ($this->logger !== null && is_callable([$this->logger, 'error'])) {
            $this->logger->error($message, $context);
        }
    }

    private function notifyHookError(string $name, Throwable $error): void
    {
        if ($this->onHookError !== null) {
            ($this->onHookError)($name, $error);
        }
    }
}
