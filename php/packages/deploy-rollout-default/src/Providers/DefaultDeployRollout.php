<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;
use Throwable;

final readonly class DefaultDeployRollout
{
    public const int DEFAULT_ROLLOUT_DRAIN_MS = 25_000;

    public const int DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS = 120_000;

    public const int DEFAULT_SOAK_PROBE_MS = 2_000;

    public const int DEFAULT_MIN_HEALTHY = 1;

    public string $name;

    public function __construct()
    {
        $this->name = 'default';
    }

    /**
     * @param  array<string,mixed>|null  $policy
     * @return array{replicas:int,minHealthy:int,soakMs:int,soakProbeMs:int,soakGraceMs:int,drainMs:int,readinessTimeoutMs:int,rollback:string,resume:bool}
     */
    public static function resolveRolloutPolicy(?array $policy, int $instanceCount): array
    {
        $soakMs = max(0, is_numeric($policy['soakMs'] ?? null) ? (int) $policy['soakMs'] : 0);
        if (! isset($policy['maxUnavailable'])) {
            $derivedFloor = self::DEFAULT_MIN_HEALTHY;
        } else {
            $maxUnavail = max(0, (int) floor((float) $policy['maxUnavailable']));
            $derivedFloor = max(1, $instanceCount - $maxUnavail);
        }
        $replicas = max(1, (int) floor((float) ($policy['replicas'] ?? $instanceCount)));
        $minHealthy = max(1, (int) floor((float) ($policy['minHealthy'] ?? $derivedFloor)));
        $soakProbeMs = max(1, (int) floor((float) ($policy['soakProbeMs'] ?? self::DEFAULT_SOAK_PROBE_MS)));
        $soakGraceMs = max(1, (int) floor((float) ($policy['soakGraceMs'] ?? ($soakMs + 60_000))));
        $drainMs = max(0, (int) floor((float) ($policy['drainMs'] ?? self::DEFAULT_ROLLOUT_DRAIN_MS)));
        $readinessTimeoutMs = max(1, (int) floor((float) ($policy['readinessTimeoutMs'] ?? self::DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS)));
        $rollback = ($policy['rollback'] ?? 'reverse') === 'none' ? 'none' : 'reverse';
        $resume = (bool) ($policy['resume'] ?? true);

        return compact(
            'replicas',
            'minHealthy',
            'soakMs',
            'soakProbeMs',
            'soakGraceMs',
            'drainMs',
            'readinessTimeoutMs',
            'rollback',
            'resume',
        );
    }

    /** @param array{retired:list<mixed>} $outcome */
    public static function describeRolloutResult(array $outcome, int $replicas): ?string
    {
        if ($replicas <= 1) {
            return null;
        }
        $copies = 'copies';
        $retiredCount = count($outcome['retired']);
        $retiredWord = $retiredCount === 1 ? 'copy' : 'copies';

        return "Running {$replicas} {$copies} of this app. Replaced {$retiredCount} old {$retiredWord} one at a time. Each was told to finish its requests first.";
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array{status:string,created:list<array<string,mixed>>,upstreams:list<array<string,mixed>>,retired:list<array<string,mixed>>,failures:list<array{instance:array<string,mixed>,step:string,error:mixed}>,rolledBack:list<string>,rollbackFailures:list<array{instance:array<string,mixed>,step:string,error:mixed}>}
     */
    public function run(array $options): array
    {
        $provider = $options['provider'] ?? null;
        if (! is_object($provider) && ! is_array($provider)) {
            throw new RuntimeException('run: provider is required');
        }
        /** @var list<array<string,mixed>> $current */
        $current = is_array($options['current'] ?? null) ? array_values($options['current']) : [];
        $rawPolicy = is_array($options['policy'] ?? null) ? $options['policy'] : null;
        $policy = self::resolveRolloutPolicy($rawPolicy, count($current) > 0 ? count($current) : 1);
        $log = self::makeLog($options['log'] ?? null);
        $sleep = is_callable($options['sleep'] ?? null)
            ? Closure::fromCallable($options['sleep'])
            : static function (int $ms): void {
                if ($ms > 0) {
                    usleep($ms * 1000);
                }
            };
        $now = is_callable($options['now'] ?? null)
            ? Closure::fromCallable($options['now'])
            : static fn (): float => microtime(true) * 1000.0;
        $isCancelled = is_callable($options['isCancelled'] ?? null) ? Closure::fromCallable($options['isCancelled']) : null;

        $hasList = self::hasFn($provider, 'list');
        $hasIsServing = self::hasFn($provider, 'isServing');

        if ($policy['soakMs'] > 0 && ! $hasIsServing) {
            throw new RuntimeException('soakMs requires provider.isServing');
        }

        /** @var list<array<string,mixed>> $created */
        $created = [];
        /** @var list<array<string,mixed>> $joined */
        $joined = [];
        /** @var array<string,true> $possiblyJoined */
        $possiblyJoined = [];
        /** @var list<array<string,mixed>> $retired */
        $retired = [];
        /** @var list<array{instance:array<string,mixed>,step:string,error:mixed}> $failures */
        $failures = [];

        $makeOutcome = static function (string $status) use (&$created, &$joined, &$retired, &$failures): array {
            return [
                'status' => $status,
                'created' => $created,
                'upstreams' => $joined,
                'retired' => $retired,
                'failures' => $failures,
                'rolledBack' => [],
                'rollbackFailures' => [],
            ];
        };

        $abort = static function (string $role, string $message, ?Throwable $cause = null) use (
            $provider,
            &$created,
            &$possiblyJoined,
            $log,
            $makeOutcome,
        ): never {
            $rolledBack = [];
            $rollbackFailures = [];
            foreach (array_reverse($created) as $instance) {
                $id = (string) ($instance['id'] ?? '');
                if (isset($possiblyJoined[$id])) {
                    try {
                        self::callFn($provider, 'leave', [$instance]);
                    } catch (Throwable $error) {
                        $rollbackFailures[] = ['instance' => $instance, 'step' => 'leave', 'error' => $error];
                        $log('Could not remove a new copy from the edge: '.$error->getMessage().'.');
                    }
                }
                try {
                    self::callFn($provider, 'destroy', [$instance]);
                    $rolledBack[] = $id;
                } catch (Throwable $error) {
                    $rollbackFailures[] = ['instance' => $instance, 'step' => 'destroy', 'error' => $error];
                    $log('Could not destroy a new copy: '.$error->getMessage().'.');
                }
            }
            throw new RolloutAbortedError($message, [
                'role' => $role,
                'rolledBack' => $rolledBack,
                'rollbackFailures' => $rollbackFailures,
                'outcome' => $makeOutcome('aborted'),
            ], $cause);
        };

        if ($policy['resume'] && $hasList) {
            try {
                $listedRaw = self::callFn($provider, 'list', []);
                /** @var list<array<string,mixed>> $listed */
                $listed = is_array($listedRaw) ? array_values($listedRaw) : [];
                $ids = [];
                foreach ($listed as $inst) {
                    $id = is_string($inst['id'] ?? null) ? $inst['id'] : '';
                    if ($id !== '') {
                        $ids[$id] = true;
                    }
                }
                if (count($listed) === $policy['replicas'] && count($ids) === count($listed)) {
                    $allServing = true;
                    if ($hasIsServing) {
                        foreach ($listed as $inst) {
                            if (! self::callFn($provider, 'isServing', [$inst])) {
                                $allServing = false;
                                break;
                            }
                        }
                    }
                    if ($allServing) {
                        $log('Rollout is already complete: '.count($listed).' instance(s) serving.');

                        return [
                            'status' => 'completed',
                            'created' => [],
                            'upstreams' => $listed,
                            'retired' => [],
                            'failures' => [],
                            'rolledBack' => [],
                            'rollbackFailures' => [],
                        ];
                    }
                }
            } catch (Throwable $error) {
                $log('Could not list the current instances ('.$error->getMessage().'); rolling anyway.');
            }
        }

        for ($index = 0; $index < $policy['replicas'] - 1; $index++) {
            if (self::cancelled($isCancelled)) {
                $abort('cancelled', 'The deploy was cancelled before all copies were started.');
            }
            try {
                /** @var array<string,mixed> $instance */
                $instance = self::callFn($provider, 'create', [$index]);
            } catch (Throwable $error) {
                $copyNum = $index + 2;
                $abort('create', "Could not start copy {$copyNum}: ".$error->getMessage(), $error);
            }
            $created[] = $instance;
            try {
                $ready = (bool) self::callFn($provider, 'waitReady', [$instance, $policy['readinessTimeoutMs']]);
            } catch (Throwable $error) {
                $copyNum = $index + 2;
                $abort('ready', "Copy {$copyNum} did not become ready: ".$error->getMessage(), $error);
            }
            if (! $ready) {
                $copyNum = $index + 2;
                $abort('ready', "Copy {$copyNum} did not become ready in time.");
            }
            $possiblyJoined[(string) ($instance['id'] ?? '')] = true;
            try {
                self::callFn($provider, 'join', [$instance]);
            } catch (Throwable $error) {
                $copyNum = $index + 2;
                $abort('join', "Copy {$copyNum} could not join the edge: ".$error->getMessage(), $error);
            }
            $joined[] = $instance;
            if ($policy['soakMs'] > 0) {
                $soaked = self::soakServing(
                    $instance,
                    static fn (array $inst): bool => (bool) self::callFn($provider, 'isServing', [$inst]),
                    $policy,
                    $now,
                    $sleep,
                    $log,
                );
                if (! $soaked) {
                    $copyNum = $index + 2;
                    $sec = (int) round($policy['soakMs'] / 1000);
                    $abort('ready', "Copy {$copyNum} did not stay healthy for {$sec} s.");
                }
            }
            $copyNum = $index + 2;
            $log("Copy {$copyNum} is ready and serving.");
        }

        if (self::cancelled($isCancelled)) {
            $abort('cancelled', 'The deploy was cancelled before retiring the old instances.');
        }
        if ($joined === []) {
            return $makeOutcome('completed');
        }
        $capacity = count($joined) + (! empty($options['primaryServing']) ? 1 : 0);
        if ($current !== [] && $capacity < $policy['minHealthy']) {
            $abort(
                'capacity',
                "Retiring the old set would leave {$capacity} healthy instances, below the floor of {$policy['minHealthy']}.",
            );
        }
        foreach ($current as $old) {
            try {
                self::callFn($provider, 'leave', [$old]);
            } catch (Throwable $error) {
                $failures[] = ['instance' => $old, 'step' => 'leave', 'error' => $error];
                $log('Could not remove an old copy from the edge: '.$error->getMessage().'.');
            }
            try {
                self::callFn($provider, 'drain', [$old, $policy['drainMs']]);
            } catch (Throwable $error) {
                $failures[] = ['instance' => $old, 'step' => 'drain', 'error' => $error];
                $log('An old copy did not finish draining cleanly: '.$error->getMessage().'.');
            }
            try {
                self::callFn($provider, 'destroy', [$old]);
                $retired[] = $old;
            } catch (Throwable $error) {
                $failures[] = ['instance' => $old, 'step' => 'destroy', 'error' => $error];
                $log('Could not destroy an old copy: '.$error->getMessage().'.');
            }
        }

        return $makeOutcome('completed');
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array{applied:list<string>,instances:list<array<string,mixed>>}
     */
    public function runInPlace(array $options): array
    {
        $provider = $options['provider'] ?? null;
        $hasProvider = is_object($provider) || is_array($provider);
        $rawPolicy = is_array($options['policy'] ?? null) ? $options['policy'] : [];

        $apply = null;
        if (is_callable($options['apply'] ?? null)) {
            $apply = Closure::fromCallable($options['apply']);
        } elseif ($hasProvider && self::hasFn($provider, 'replace')) {
            $apply = static function (array $m) use ($provider): void {
                self::callFn($provider, 'replace', [$m]);
            };
        }

        $restore = null;
        if (($rawPolicy['rollback'] ?? 'reverse') !== 'none') {
            if (is_callable($options['rollback'] ?? null)) {
                $restore = Closure::fromCallable($options['rollback']);
            } elseif ($hasProvider && self::hasFn($provider, 'restore')) {
                $restore = static function (array $m) use ($provider): void {
                    self::callFn($provider, 'restore', [$m]);
                };
            }
        }

        $probe = is_callable($options['probeServing'] ?? null) ? Closure::fromCallable($options['probeServing']) : null;
        $sleep = is_callable($options['sleep'] ?? null)
            ? Closure::fromCallable($options['sleep'])
            : static function (int $ms): void {
                if ($ms > 0) {
                    usleep($ms * 1000);
                }
            };
        $now = is_callable($options['now'] ?? null)
            ? Closure::fromCallable($options['now'])
            : static fn (): float => microtime(true) * 1000.0;
        $isCancelled = is_callable($options['isCancelled'] ?? null) ? Closure::fromCallable($options['isCancelled']) : null;

        /** @var list<array<string,mixed>> $machines */
        $machines = is_array($options['machines'] ?? null) ? array_values($options['machines']) : [];
        if ($machines === [] && $hasProvider && self::hasFn($provider, 'list')) {
            $listed = self::callFn($provider, 'list', []);
            if (is_array($listed)) {
                /** @var list<array<string,mixed>> $machines */
                $machines = array_values($listed);
            }
        }
        if ($machines === []) {
            throw new RuntimeException('runInPlace: no instances to roll');
        }
        $ids = [];
        foreach ($machines as $machine) {
            $id = is_string($machine['id'] ?? null) ? $machine['id'] : '';
            if ($id === '' || isset($ids[$id])) {
                throw new RuntimeException('runInPlace: missing or duplicate instance id in the target list');
            }
            $ids[$id] = true;
        }

        $probeServing = static function (string $id) use ($probe, $hasProvider, $provider, $machines): bool {
            if ($probe !== null) {
                return (bool) $probe($id);
            }
            if ($hasProvider && self::hasFn($provider, 'isServing')) {
                foreach ($machines as $candidate) {
                    if ($candidate['id'] === $id) {
                        return (bool) self::callFn($provider, 'isServing', [$candidate]);
                    }
                }
            }
            throw new RuntimeException('runInPlace: no probeServing and no provider.isServing');
        };

        $policy = self::resolveRolloutPolicy(array_merge($rawPolicy, ['replicas' => count($machines)]), count($machines));
        if ($policy['soakMs'] > 0 && $probe === null && ! $hasProvider) {
            throw new RuntimeException("runInPlace: soakMs requires probeServing \u{2014} a soak needs something to ask");
        }
        if (count($machines) > 1 && $probe === null && ! $hasProvider) {
            throw new RuntimeException(
                "runInPlace: probeServing is required with more than one instance \u{2014} without it the roll cannot prove another instance is serving before a restart",
            );
        }
        if ($apply === null) {
            throw new RuntimeException("runInPlace: nothing to apply \u{2014} pass apply or a provider");
        }
        if ($restore === null && $policy['rollback'] === 'reverse') {
            throw new RuntimeException("runInPlace: nothing to roll back with \u{2014} pass rollback or a provider");
        }

        $log = self::makeLog($options['log'] ?? null);
        /** @var list<array<string,mixed>> $touched */
        $touched = [];
        /** @var list<string> $applied */
        $applied = [];
        $betweenMs = max(0, (int) floor((float) ($options['betweenMs'] ?? 0)));

        foreach ($machines as $index => $machine) {
            $machineId = (string) $machine['id'];
            if (self::cancelled($isCancelled)) {
                self::abortInPlace(
                    new RolloutAbortedError('The rollout was cancelled before the next instance.', ['role' => 'cancelled']),
                    $touched,
                    $restore,
                    $log,
                );
            }
            if (count($machines) > 1) {
                $serving = 0;
                foreach ($machines as $candidate) {
                    $cid = (string) $candidate['id'];
                    if ($cid === $machineId) {
                        continue;
                    }
                    try {
                        if ($probeServing($cid)) {
                            $serving++;
                        }
                    } catch (Throwable) {
                        // Counted as not serving.
                    }
                }
                $floor = min($policy['minHealthy'], count($machines) - 1);
                if ($serving < $floor) {
                    $servingWord = $serving === 1 ? 'instance is' : 'instances are';
                    $floorWord = $floor === 1 ? 'is' : 'are';
                    $err = new RolloutAbortedError(
                        "refusing to change instance {$machineId}: {$serving} other {$servingWord} serving but {$floor} {$floorWord} required, so this step would take capacity below the floor",
                        ['role' => 'capacity', 'failed' => $machineId],
                    );
                    if ($touched !== []) {
                        self::abortInPlace($err, $touched, $restore, $log);
                    }
                    throw $err;
                }
                $servingWord = $serving === 1 ? 'instance is' : 'instances are';
                $log("Instance {$machineId}: {$serving} other {$servingWord} serving.");
            }

            $touched[] = $machine;
            try {
                $apply($machine);
            } catch (Throwable $error) {
                self::abortInPlace(
                    new RolloutAbortedError(
                        "instance {$machineId} failed: ".$error->getMessage(),
                        ['role' => 'replace', 'failed' => $machineId],
                        $error,
                    ),
                    $touched,
                    $restore,
                    $log,
                );
            }
            if ($policy['soakMs'] > 0) {
                $soaked = self::soakServing(
                    $machine,
                    static fn (array $candidate): bool => $probeServing((string) $candidate['id']),
                    $policy,
                    $now,
                    $sleep,
                    $log,
                );
                if (! $soaked) {
                    $sec = (int) round($policy['soakMs'] / 1000);
                    self::abortInPlace(
                        new RolloutAbortedError(
                            "instance {$machineId} did not stay healthy for {$sec} s after the change \u{2014} refusing to take the next instance out of rotation",
                            ['role' => 'ready', 'failed' => $machineId],
                        ),
                        $touched,
                        $restore,
                        $log,
                    );
                }
            }
            $applied[] = $machineId;
            if ($betweenMs > 0 && $index < count($machines) - 1) {
                $sleep($betweenMs);
            }
        }

        return ['applied' => $applied, 'instances' => $machines];
    }

    /**
     * @param  array<string,mixed>  $instance
     * @param  Closure(array<string,mixed>):bool  $isServing
     * @param  array{soakMs:int,soakProbeMs:int,soakGraceMs:int}  $policy
     * @param  Closure():(int|float)  $now
     * @param  Closure(int):void  $sleep
     * @param  Closure(string):void  $log
     */
    private static function soakServing(
        array $instance,
        Closure $isServing,
        array $policy,
        Closure $now,
        Closure $sleep,
        Closure $log,
    ): bool {
        $started = (float) $now();
        $deadline = $started + $policy['soakGraceMs'];
        $healthySince = null;
        $lastHealthy = false;
        $id = (string) ($instance['id'] ?? '');

        for (; ;) {
            try {
                $healthy = $isServing($instance) === true;
            } catch (Throwable) {
                $healthy = false;
            }
            $at = (float) $now();
            if ($healthy) {
                if ($healthySince === null) {
                    $healthySince = $at;
                }
                if (($at - $healthySince) >= $policy['soakMs']) {
                    $sec = (int) round($policy['soakMs'] / 1000);
                    $log("Instance {$id}: healthy for {$sec} s.");

                    return true;
                }
            } else {
                if ($lastHealthy) {
                    $log("Instance {$id}: stopped answering \u{2014} restarting its soak window.");
                }
                $healthySince = null;
            }
            $lastHealthy = $healthy;
            if ($at >= $deadline) {
                $log("Instance {$id}: never stayed healthy for the soak window \u{2014} giving up.");

                return false;
            }
            $sleep((int) max(1, min($policy['soakProbeMs'], $deadline - $at)));
        }
    }

    /**
     * @param  list<array<string,mixed>>  $touched
     * @param  ?Closure(array<string,mixed>):void  $restore
     * @param  Closure(string):void  $log
     */
    private static function abortInPlace(
        RolloutAbortedError $abort,
        array $touched,
        ?Closure $restore,
        Closure $log,
    ): never {
        $rolledBack = [];
        $rollbackFailures = [];
        if ($restore !== null) {
            foreach (array_reverse($touched) as $machine) {
                $id = (string) ($machine['id'] ?? '');
                try {
                    $log("Rolling instance {$id} back to the old build.");
                    $restore($machine);
                    $rolledBack[] = $id;
                } catch (Throwable $error) {
                    $rollbackFailures[] = ['instance' => $machine, 'step' => 'restore', 'error' => $error];
                    $log("Could not roll instance {$id} back: ".$error->getMessage());
                }
            }
        }
        throw new RolloutAbortedError($abort->getMessage(), [
            'role' => $abort->role,
            'failed' => $abort->failed,
            'rolledBack' => $rolledBack,
            'rollbackFailures' => $rollbackFailures,
            'outcome' => $abort->outcome,
        ], $abort->getPrevious());
    }

    private static function cancelled(?Closure $isCancelled): bool
    {
        if ($isCancelled === null) {
            return false;
        }
        try {
            return (bool) $isCancelled();
        } catch (Throwable) {
            return false;
        }
    }

    /** @return Closure(string):void */
    private static function makeLog(mixed $sink): Closure
    {
        return static function (string $line) use ($sink): void {
            if (! is_callable($sink)) {
                return;
            }
            try {
                $sink($line);
            } catch (Throwable) {
                // Ignore logger errors.
            }
        };
    }

    /** @param object|array<string,mixed> $target */
    private static function hasFn(object|array $target, string $method): bool
    {
        if (is_array($target)) {
            return isset($target[$method]) && is_callable($target[$method]);
        }

        return method_exists($target, $method);
    }

    /**
     * @param  object|array<string,mixed>  $target
     * @param  list<mixed>  $args
     */
    private static function callFn(object|array $target, string $method, array $args): mixed
    {
        if (is_array($target)) {
            $fn = $target[$method] ?? null;
            if (! is_callable($fn)) {
                throw new RuntimeException("Provider missing method {$method}");
            }

            return $fn(...$args);
        }

        return $target->{$method}(...$args);
    }
}
