<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Molecule\Core\ProcessLifecycleProvider;
use stdClass;
use Throwable;

/**
 * @phpstan-import-type WarmupStep from ProcessLifecycleProvider
 * @phpstan-import-type WarmupStepReport from ProcessLifecycleProvider
 * @phpstan-import-type WarmupReport from ProcessLifecycleProvider
 */
final class WarmupGate
{
    public const int DEFAULT_WARMUP_TIMEOUT_MS = 45_000;

    public const int DEFAULT_CONSECUTIVE_READY_PASSES = 2;

    private readonly int $defaultTimeoutMs;

    private readonly int $requiredPasses;

    /** @var Closure():int */
    private readonly Closure $now;

    private readonly ?object $logger;

    /** @var array<string,array{token:stdClass,step:WarmupStep}> */
    private array $steps = [];

    private bool $settled = false;

    /** @var WarmupReport|null */
    private ?array $report = null;

    private int $generation = 0;

    private int $streak = 0;

    /** @param array{timeoutMs?:int,consecutivePasses?:int,now?:Closure():int,logger?:object} $options */
    public function __construct(array $options = [])
    {
        $this->defaultTimeoutMs = $options['timeoutMs'] ?? self::DEFAULT_WARMUP_TIMEOUT_MS;
        $this->requiredPasses = max(1, $options['consecutivePasses'] ?? self::DEFAULT_CONSECUTIVE_READY_PASSES);
        $this->now = $options['now'] ?? static fn (): int => (int) floor(microtime(true) * 1000);
        $this->logger = $options['logger'] ?? null;
    }

    /**
     * @param  WarmupStep  $step
     * @return Closure():void
     */
    public function registerStep(array $step): Closure
    {
        $name = $step['name'];
        $token = new stdClass;
        $this->steps[$name] = ['token' => $token, 'step' => $step];

        return function () use ($name, $token): void {
            if (($this->steps[$name]['token'] ?? null) === $token) {
                unset($this->steps[$name]);
            }
        };
    }

    /**
     * @param  list<WarmupStep>  $extraSteps
     * @param  array{timeoutMs?:int,logger?:object}  $runOptions
     * @return WarmupReport
     */
    public function run(array $extraSteps = [], array $runOptions = []): array
    {
        if ($this->report !== null) {
            return $this->report;
        }

        $passGeneration = $this->generation;
        $passTimeoutMs = $runOptions['timeoutMs'] ?? $this->defaultTimeoutMs;
        $passLog = $runOptions['logger'] ?? $this->logger;
        $started = ($this->now)();

        $all = array_merge(array_column($this->steps, 'step'), $extraSteps);
        $reports = [];
        foreach ($all as $step) {
            $reports[] = $this->runStep($step, $passTimeoutMs, $passLog);
        }

        $ok = array_all($reports, static fn (array $entry): bool => $entry['ok']);
        $report = [
            'ok' => $ok,
            'durationMs' => ($this->now)() - $started,
            'steps' => $reports,
        ];

        if ($passGeneration === $this->generation) {
            $this->settled = true;
            $this->report = $report;
        }

        return $report;
    }

    public function isSettled(): bool
    {
        return $this->settled;
    }

    public function markSettled(): void
    {
        $this->settled = true;
    }

    public function observe(bool $passing): bool
    {
        if (! $this->settled || ! $passing) {
            $this->streak = 0;

            return false;
        }

        $this->streak += 1;

        return $this->streak >= $this->requiredPasses;
    }

    public function reset(): void
    {
        $this->settled = false;
        $this->report = null;
        $this->generation += 1;
        $this->streak = 0;
    }

    /**
     * @param  WarmupStep  $step
     * @return WarmupStepReport
     */
    private function runStep(array $step, int $defaultTimeoutMs, ?object $log): array
    {
        $started = ($this->now)();
        $timeoutMs = $step['timeoutMs'] ?? $defaultTimeoutMs;

        try {
            ($step['run'])();
            $durationMs = ($this->now)() - $started;
            if ($timeoutMs > 0 && $durationMs > $timeoutMs) {
                if ($log !== null && is_callable([$log, 'warn'])) {
                    $log->warn("Warm-up step '{$step['name']}' did not settle within {$timeoutMs}ms; readiness opens when the pass settles.");
                }

                return [
                    'name' => $step['name'],
                    'ok' => false,
                    'durationMs' => $durationMs,
                    'error' => "timed out after {$timeoutMs}ms",
                    'timedOut' => true,
                ];
            }

            return [
                'name' => $step['name'],
                'ok' => true,
                'durationMs' => $durationMs,
            ];
        } catch (Throwable $error) {
            if ($log !== null && is_callable([$log, 'error'])) {
                $log->error("Warm-up step '{$step['name']}' failed; readiness opens when the pass settles.", ['error' => $error]);
            }

            return [
                'name' => $step['name'],
                'ok' => false,
                'durationMs' => ($this->now)() - $started,
                'error' => $error->getMessage(),
            ];
        }
    }
}
