<?php

declare(strict_types=1);

namespace Molecule\Server;

use Closure;
use Throwable;

final class ExpressLifecycle
{
    private int $startedAtMs;

    private string $currentState = 'starting';

    private int $inFlight = 0;

    private ?string $drainReason = null;

    private bool $warm = false;

    private int $consecutiveReadyPasses;

    private int $readyStreak = 0;

    /** @var array{ok:bool,durationMs:int,steps:list<array<string,mixed>>}|null */
    private ?array $warmupReport = null;

    /** @var array<string,mixed>|null */
    private ?array $shutdownReport = null;

    /** @var list<array{check:array{name:string,check:callable,critical?:bool,timeoutMs?:int},seq:int}> */
    private array $readinessChecks = [];

    /** @var list<array{check:array{name:string,check:callable,critical?:bool,timeoutMs?:int},seq:int}> */
    private array $livenessChecks = [];

    /** @var list<array{hook:array{name:string,run:callable,order?:int,timeoutMs?:int},seq:int}> */
    private array $shutdownHooks = [];

    /** @var list<array{hook:array{name:string,run:callable,order?:int,timeoutMs?:int},seq:int}> */
    private array $drainHooks = [];

    /** @var list<array{step:array{name:string,run:callable,timeoutMs?:int},seq:int}> */
    private array $warmupSteps = [];

    private int $sequence = 0;

    public function __construct(int $consecutiveReadyPasses = 2)
    {
        $this->startedAtMs = (int) floor(microtime(true) * 1000);
        $this->consecutiveReadyPasses = max(1, $consecutiveReadyPasses);
    }

    public function state(): string
    {
        return $this->currentState;
    }

    public function markReady(): void
    {
        if ($this->currentState === 'starting') {
            $this->currentState = 'ready';
        }
        $this->runWarmup();
    }

    public function isDraining(): bool
    {
        return $this->currentState === 'draining' || $this->currentState === 'stopped';
    }

    public function startDraining(?string $reason = null): void
    {
        if ($this->currentState === 'stopped') {
            return;
        }
        $this->drainReason = $reason ?? $this->drainReason;
        $this->currentState = 'draining';
    }

    public function beginRequest(): Closure
    {
        $this->inFlight++;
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

    public function waitForRequestsToDrain(int $timeoutMs = 0): bool
    {
        return $this->inFlight === 0;
    }

    /** @param array{name:string,check:callable,critical?:bool,timeoutMs?:int} $check */
    public function registerReadinessCheck(array $check): Closure
    {
        $seq = $this->sequence++;
        $this->readinessChecks[] = ['check' => $check, 'seq' => $seq];

        return function () use ($seq): void {
            $this->readinessChecks = array_values(array_filter(
                $this->readinessChecks,
                static fn (array $entry): bool => $entry['seq'] !== $seq,
            ));
        };
    }

    /** @param array{name:string,check:callable,critical?:bool,timeoutMs?:int} $check */
    public function registerLivenessCheck(array $check): Closure
    {
        $seq = $this->sequence++;
        $this->livenessChecks[] = ['check' => $check, 'seq' => $seq];

        return function () use ($seq): void {
            $this->livenessChecks = array_values(array_filter(
                $this->livenessChecks,
                static fn (array $entry): bool => $entry['seq'] !== $seq,
            ));
        };
    }

    /** @param array{name:string,run:callable,order?:int,timeoutMs?:int} $hook */
    public function registerShutdownHook(array $hook): Closure
    {
        $seq = $this->sequence++;
        $this->shutdownHooks[] = ['hook' => $hook, 'seq' => $seq];

        return function () use ($seq): void {
            $this->shutdownHooks = array_values(array_filter(
                $this->shutdownHooks,
                static fn (array $entry): bool => $entry['seq'] !== $seq,
            ));
        };
    }

    /** @param array{name:string,run:callable,order?:int,timeoutMs?:int} $hook */
    public function registerDrainHook(array $hook): Closure
    {
        $seq = $this->sequence++;
        $this->drainHooks[] = ['hook' => $hook, 'seq' => $seq];

        return function () use ($seq): void {
            $this->drainHooks = array_values(array_filter(
                $this->drainHooks,
                static fn (array $entry): bool => $entry['seq'] !== $seq,
            ));
        };
    }

    /** @param array{name:string,run:callable,timeoutMs?:int} $step */
    public function registerWarmupStep(array $step): Closure
    {
        $seq = $this->sequence++;
        $this->warmupSteps[] = ['step' => $step, 'seq' => $seq];

        return function () use ($seq): void {
            $this->warmupSteps = array_values(array_filter(
                $this->warmupSteps,
                static fn (array $entry): bool => $entry['seq'] !== $seq,
            ));
        };
    }

    /** @return array{ok:bool,durationMs:int,steps:list<array<string,mixed>>} */
    public function runWarmup(): array
    {
        if ($this->warmupReport !== null) {
            return $this->warmupReport;
        }
        $start = (int) floor(microtime(true) * 1000);
        $steps = [];
        foreach ($this->warmupSteps as $entry) {
            $steps[] = self::runStep($entry['step']['name'], $entry['step']['run']);
        }
        $this->warm = true;
        $this->warmupReport = [
            'ok' => ! array_any($steps, static fn (array $s): bool => ! $s['ok']),
            'durationMs' => max(0, (int) floor(microtime(true) * 1000) - $start),
            'steps' => $steps,
        ];

        return $this->warmupReport;
    }

    public function isWarm(): bool
    {
        return $this->warm;
    }

    /** @return list<array<string,mixed>> */
    public function runDrainHooks(?string $reason = null): array
    {
        $effectiveReason = $reason ?? $this->drainReason;
        $ordered = $this->drainHooks;
        usort($ordered, static fn (array $a, array $b): int => (($a['hook']['order'] ?? 0) <=> ($b['hook']['order'] ?? 0)) ?: ($a['seq'] <=> $b['seq']));
        $reports = [];
        foreach ($ordered as $entry) {
            $reports[] = self::runStep($entry['hook']['name'], static fn () => ($entry['hook']['run'])($effectiveReason));
        }

        return $reports;
    }

    /** @return array{ready:bool,state:string,draining:bool,warm:bool,inFlightRequests:int,checks:list<array<string,mixed>>} */
    public function isReady(): array
    {
        if ($this->isDraining()) {
            return [
                'ready' => false,
                'state' => $this->currentState,
                'draining' => true,
                'warm' => $this->warm,
                'inFlightRequests' => $this->inFlight,
                'checks' => [],
            ];
        }
        $checks = array_map(static fn (array $entry): array => self::runCheck($entry['check']), $this->readinessChecks);
        $criticalOk = ! array_any($checks, static fn (array $c): bool => $c['critical'] && ! $c['ok']);
        $passing = $this->currentState === 'ready' && $criticalOk;
        if (! $this->warm || ! $passing) {
            $this->readyStreak = 0;
            $ready = false;
        } else {
            $this->readyStreak++;
            $ready = $this->readyStreak >= $this->consecutiveReadyPasses;
        }

        return [
            'ready' => $ready,
            'state' => $this->currentState,
            'draining' => false,
            'warm' => $this->warm,
            'inFlightRequests' => $this->inFlight,
            'checks' => $checks,
        ];
    }

    /** @return array{live:bool,state:string,uptimeMs:int,checks:list<array<string,mixed>>} */
    public function isLive(): array
    {
        $checks = array_map(static fn (array $entry): array => self::runCheck($entry['check']), $this->livenessChecks);
        $criticalOk = ! array_any($checks, static fn (array $c): bool => $c['critical'] && ! $c['ok']);

        return [
            'live' => $this->currentState !== 'stopped' && $criticalOk,
            'state' => $this->currentState,
            'uptimeMs' => max(0, (int) floor(microtime(true) * 1000) - $this->startedAtMs),
            'checks' => $checks,
        ];
    }

    /** @return array<string,mixed> */
    public function runShutdownHooks(?string $reason = null): array
    {
        if ($this->shutdownReport !== null) {
            return $this->shutdownReport;
        }
        $inFlightAtStart = $this->inFlight;
        $start = (int) floor(microtime(true) * 1000);
        $finalReason = $reason ?? $this->drainReason;
        $ordered = $this->shutdownHooks;
        usort($ordered, static fn (array $a, array $b): int => (($a['hook']['order'] ?? 0) <=> ($b['hook']['order'] ?? 0)) ?: ($a['seq'] <=> $b['seq']));
        $hooks = [];
        foreach ($ordered as $entry) {
            $hooks[] = self::runStep($entry['hook']['name'], $entry['hook']['run']);
        }
        $this->currentState = 'stopped';
        $report = [
            'state' => $this->currentState,
            'durationMs' => max(0, (int) floor(microtime(true) * 1000) - $start),
            'inFlightAtStart' => $inFlightAtStart,
            'hooks' => $hooks,
        ];
        if ($finalReason !== null) {
            $report['reason'] = $finalReason;
        }
        $this->shutdownReport = $report;

        return $report;
    }

    /**
     * @param  array{name:string,check:callable,critical?:bool,timeoutMs?:int}  $check
     * @return array{name:string,ok:bool,critical:bool,durationMs:int,detail?:string}
     */
    private static function runCheck(array $check): array
    {
        $start = (int) floor(microtime(true) * 1000);
        $critical = ($check['critical'] ?? true) !== false;
        try {
            $outcome = ($check['check'])();
            $durationMs = max(0, (int) floor(microtime(true) * 1000) - $start);
            if ($outcome === false) {
                return ['name' => $check['name'], 'ok' => false, 'critical' => $critical, 'durationMs' => $durationMs];
            }
            if (is_array($outcome) && array_key_exists('ok', $outcome)) {
                $res = ['name' => $check['name'], 'ok' => (bool) $outcome['ok'], 'critical' => $critical, 'durationMs' => $durationMs];
                if (isset($outcome['detail'])) {
                    $res['detail'] = (string) $outcome['detail'];
                }

                return $res;
            }

            return ['name' => $check['name'], 'ok' => true, 'critical' => $critical, 'durationMs' => $durationMs];
        } catch (Throwable $e) {
            return [
                'name' => $check['name'],
                'ok' => false,
                'critical' => $critical,
                'durationMs' => max(0, (int) floor(microtime(true) * 1000) - $start),
                'detail' => $e->getMessage(),
            ];
        }
    }

    /** @return array{name:string,ok:bool,durationMs:int,error?:string} */
    private static function runStep(string $name, callable $fn): array
    {
        $start = (int) floor(microtime(true) * 1000);
        try {
            $fn();

            return ['name' => $name, 'ok' => true, 'durationMs' => max(0, (int) floor(microtime(true) * 1000) - $start)];
        } catch (Throwable $e) {
            return [
                'name' => $name,
                'ok' => false,
                'durationMs' => max(0, (int) floor(microtime(true) * 1000) - $start),
                'error' => $e->getMessage(),
            ];
        }
    }
}
