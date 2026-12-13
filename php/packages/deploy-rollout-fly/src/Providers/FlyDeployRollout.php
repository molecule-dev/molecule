<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;
use Symfony\Component\Process\Process;

final readonly class FlyDeployRollout
{
    /**
     * @param  array{cwd?:string}  $options
     * @return Closure(list<string>): array{status:?int,stdout:string,stderr:string}
     */
    public static function flyctlRunner(array $options = []): Closure
    {
        $cwd = $options['cwd'] ?? null;

        return static function (array $args) use ($cwd): array {
            $process = new Process(['flyctl', ...$args], $cwd, null, null, 300.0);
            $code = $process->run();

            return [
                'status' => $code,
                'stdout' => $process->getOutput(),
                'stderr' => $process->getErrorOutput(),
            ];
        };
    }

    public static function parseFlyDurationMs(mixed $value): int
    {
        if (! is_string($value) || $value !== trim($value) || preg_match('/^(?:[0-9]+(?:ms|s|m|h))+$/D', $value) !== 1) {
            return 0;
        }
        $total = 0;
        preg_match_all('/(\d+)(ms|s|m|h)/', $value, $matches, PREG_SET_ORDER);
        $scales = ['ms' => 1, 's' => 1000, 'm' => 60000, 'h' => 3600000];
        foreach ($matches as $m) {
            $total += (int) $m[1] * $scales[$m[2]];
        }

        return $total;
    }

    public static function serviceCheckGraceMs(mixed $machine): int
    {
        if (! is_array($machine)) {
            return 0;
        }
        $config = is_array($machine['config'] ?? null) ? $machine['config'] : [];
        $services = $config['services'] ?? null;
        if (! is_array($services)) {
            return 0;
        }
        $longest = 0;
        foreach ($services as $service) {
            if (! is_array($service) || ! is_array($service['checks'] ?? null)) {
                continue;
            }
            foreach ($service['checks'] as $check) {
                if (is_array($check)) {
                    $longest = max($longest, self::parseFlyDurationMs($check['grace_period'] ?? null));
                }
            }
        }

        return $longest;
    }

    /** @return list<array{id:string,state:string,imageRef:?string,version:?string,gracePeriodMs:int}> */
    public static function parseFlyMachineList(string $json): array
    {
        try {
            $parsed = json_decode($json, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new RuntimeException('could not parse the flyctl Machine list');
        }
        if (! is_array($parsed) || ! array_is_list($parsed)) {
            throw new RuntimeException('flyctl machine list did not return an array');
        }

        $out = [];
        foreach ($parsed as $machine) {
            $m = is_array($machine) ? $machine : [];
            $config = is_array($m['config'] ?? null) ? $m['config'] : [];
            $imageRef = self::readImageRef($config['image'] ?? null) ?? self::readImageRef($m['image_ref'] ?? null);
            $id = is_string($m['id'] ?? null) ? $m['id'] : '';
            $version = null;
            if (is_string($m['instance_id'] ?? null) && $m['instance_id'] !== '') {
                $version = $m['instance_id'];
            } elseif (is_string($m['version'] ?? null) && $m['version'] !== '') {
                $version = $m['version'];
            }
            $out[] = [
                'id' => $id,
                'state' => is_string($m['state'] ?? null) ? $m['state'] : '',
                'imageRef' => $imageRef,
                'version' => $version,
                'gracePeriodMs' => self::serviceCheckGraceMs($m),
            ];
        }

        return $out;
    }

    /**
     * @param  list<array{id:string,state:string,imageRef:?string,version:?string,gracePeriodMs:int}>  $machines
     * @param  array{appName?:string}  $options
     * @return array{ids:list<string>,imageRef:string,machineVersions:array<string,string>}
     */
    public static function assertHomogeneousFlyMachines(array $machines, array $options = []): array
    {
        $app = isset($options['appName']) && $options['appName'] !== '' ? $options['appName'] : 'the app';
        if ($machines === []) {
            throw new RuntimeException("{$app} has no Machines");
        }
        $stopped = array_values(array_filter($machines, static fn (array $m): bool => $m['state'] !== 'started'));
        if ($stopped !== []) {
            $desc = implode(', ', array_map(static fn (array $m): string => "{$m['id']} ({$m['state']})", $stopped));
            throw new RuntimeException(
                "{$app} machine(s) {$desc} are not started \u{2014} start them before rolling so every Machine gets the change",
            );
        }

        $seen = [];
        $imageRefs = [];
        $ids = [];
        $machineVersions = [];
        foreach ($machines as $machine) {
            self::requireMachineId($machine['id']);
            if (isset($seen[$machine['id']])) {
                throw new RuntimeException("Duplicate machine {$machine['id']} in {$app}");
            }
            $seen[$machine['id']] = true;
            if ($machine['imageRef'] === null || $machine['imageRef'] === '') {
                throw new RuntimeException(
                    "machine {$machine['id']} has no readable image ref \u{2014} a change that cannot name its image would outlive it",
                );
            }
            if ($machine['version'] === null || $machine['version'] === '') {
                throw new RuntimeException(
                    "machine {$machine['id']} has no configuration version (instance_id/version) \u{2014} a change bound only to the image ref survives a same-tag redeploy",
                );
            }
            $ids[] = $machine['id'];
            $imageRefs[$machine['imageRef']] = true;
            $machineVersions[$machine['id']] = $machine['version'];
        }

        $uniqueImages = array_keys($imageRefs);
        if (count($uniqueImages) > 1) {
            $joined = implode(', ', $uniqueImages);
            throw new RuntimeException(
                "{$app} Machines are running MIXED builds (images: {$joined}) \u{2014} a deploy is in flight or a Machine was started separately. Wait for it to settle, then re-run.",
            );
        }

        return [
            'ids' => $ids,
            'imageRef' => $uniqueImages[0],
            'machineVersions' => $machineVersions,
        ];
    }

    /**
     * @param  array{app:string,run?:callable}  $options
     * @return list<array{id:string,state:string,imageRef:?string,version:?string,gracePeriodMs:int}>
     */
    public static function listFlyMachines(array $options): array
    {
        self::requireAppName($options['app']);
        $run = isset($options['run']) ? Closure::fromCallable($options['run']) : self::flyctlRunner();

        return self::parseFlyMachineList(self::machineCommand($run, ['machine', 'list', '--app', $options['app'], '--json']));
    }

    /**
     * @param  array{app:string,run?:callable,restartBudgetMs?:int,pollMs?:int}  $options
     */
    public static function restartFlyMachine(array $options, string $machineId): bool
    {
        self::requireAppName($options['app']);
        self::requireMachineId($machineId);
        $run = isset($options['run']) ? Closure::fromCallable($options['run']) : self::flyctlRunner();
        $budgetMs = max(0, $options['restartBudgetMs'] ?? 360_000);
        $pollMs = max(1, $options['pollMs'] ?? 5_000);

        self::machineCommand($run, ['machine', 'restart', $machineId, '--app', $options['app']]);
        $deadline = (microtime(true) * 1000.0) + $budgetMs;
        $started = false;

        for (; ;) {
            $state = null;
            foreach (self::listFlyMachines(['app' => $options['app'], 'run' => $run]) as $machine) {
                if ($machine['id'] === $machineId) {
                    $state = $machine['state'];
                    break;
                }
            }
            if ($state === 'started') {
                return true;
            }
            if (! $started && ($state === 'stopped' || $state === 'suspended')) {
                self::machineCommand($run, ['machine', 'start', $machineId, '--app', $options['app']]);
                $started = true;
            }
            $remaining = $deadline - (microtime(true) * 1000.0);
            if ($remaining <= 0) {
                return false;
            }
            usleep((int) min($pollMs, $remaining) * 1000);
        }
    }

    /**
     * @param  array{app:string,run?:callable,isServing:callable,replace?:callable,restore?:callable,restartBudgetMs?:int,pollMs?:int}  $options
     * @return array<string,mixed>
     */
    public static function createFlyInPlaceProvider(array $options): array
    {
        self::requireAppName($options['app']);
        $app = $options['app'];
        $run = isset($options['run']) ? Closure::fromCallable($options['run']) : self::flyctlRunner();
        $isServing = Closure::fromCallable($options['isServing']);
        $replace = isset($options['replace']) ? Closure::fromCallable($options['replace']) : null;
        $restore = isset($options['restore']) ? Closure::fromCallable($options['restore']) : null;
        $restartBudgetMs = $options['restartBudgetMs'] ?? null;
        $pollMs = $options['pollMs'] ?? null;

        return [
            'name' => "fly:{$app}",
            'list' => static fn (): array => self::listFlyMachines(['app' => $app, 'run' => $run]),
            'isServing' => static fn (array $machine): bool => (bool) $isServing((string) $machine['id']),
            'replace' => static function (array $machine) use ($replace, $app, $run, $restartBudgetMs, $pollMs): void {
                $id = (string) $machine['id'];
                if ($replace !== null) {
                    $replace($id);

                    return;
                }
                $opts = ['app' => $app, 'run' => $run];
                if ($restartBudgetMs !== null) {
                    $opts['restartBudgetMs'] = $restartBudgetMs;
                }
                if ($pollMs !== null) {
                    $opts['pollMs'] = $pollMs;
                }
                if (! self::restartFlyMachine($opts, $id)) {
                    throw new RuntimeException("machine {$id} did not reach started after a restart");
                }
            },
            'restore' => static function (array $machine) use ($restore): void {
                if ($restore === null) {
                    throw new RuntimeException("Fly in-place rollout has no restore path \u{2014} pass options.restore");
                }
                $restore((string) $machine['id']);
            },
        ];
    }

    /**
     * @param  array{app:string,run?:callable,launch:callable,isServing:callable,join?:callable,leave?:callable,stopBudgetMs?:int}  $options
     * @return array<string,mixed>
     */
    public static function createFlyInstanceProvider(array $options): array
    {
        self::requireAppName($options['app']);
        $app = $options['app'];
        $run = isset($options['run']) ? Closure::fromCallable($options['run']) : self::flyctlRunner();
        $launch = Closure::fromCallable($options['launch']);
        $isServing = Closure::fromCallable($options['isServing']);
        $join = isset($options['join']) ? Closure::fromCallable($options['join']) : null;
        $leave = isset($options['leave']) ? Closure::fromCallable($options['leave']) : null;
        $stopBudgetMs = $options['stopBudgetMs'] ?? 60_000;

        return [
            'name' => "fly:{$app}",
            'list' => static fn (): array => self::listFlyMachines(['app' => $app, 'run' => $run]),
            'create' => static function (int $index) use ($launch): array {
                /** @var array<string,mixed> $machine */
                $machine = $launch($index);
                self::requireMachineId((string) ($machine['id'] ?? ''));

                return $machine;
            },
            'waitReady' => static fn (array $machine, int $timeoutMs): bool => (bool) $isServing($machine),
            'isServing' => static fn (array $machine): bool => (bool) $isServing($machine),
            'join' => static function (array $machine) use ($join): void {
                if ($join !== null) {
                    $join($machine);
                }
            },
            'leave' => static function (array $machine) use ($leave): void {
                if ($leave !== null) {
                    $leave($machine);
                }
            },
            'drain' => static function (array $machine, int $drainMs) use ($app, $run, $stopBudgetMs): void {
                $budget = min($drainMs, $stopBudgetMs);
                if ($budget <= 0) {
                    return;
                }
                $id = (string) ($machine['id'] ?? '');
                self::requireMachineId($id);
                self::machineCommand($run, ['machine', 'stop', $id, '--app', $app]);
                $pollMs = 2000;
                $deadline = (microtime(true) * 1000.0) + $budget;
                for (; ;) {
                    $state = null;
                    foreach (self::listFlyMachines(['app' => $app, 'run' => $run]) as $candidate) {
                        if ($candidate['id'] === $id) {
                            $state = $candidate['state'];
                            break;
                        }
                    }
                    if ($state === 'stopped' || $state === 'destroyed' || $state === null) {
                        return;
                    }
                    $remaining = $deadline - (microtime(true) * 1000.0);
                    if ($remaining <= 0) {
                        return;
                    }
                    usleep((int) min($pollMs, $remaining) * 1000);
                }
            },
            'destroy' => static function (array $machine) use ($app, $run): void {
                $id = (string) ($machine['id'] ?? '');
                self::requireMachineId($id);
                self::machineCommand($run, ['machine', 'destroy', $id, '--app', $app, '--force']);
            },
        ];
    }

    private static function readImageRef(mixed $image): ?string
    {
        if (is_string($image)) {
            return $image !== '' ? $image : null;
        }
        if (! is_array($image)) {
            return null;
        }
        $registry = is_string($image['registry'] ?? null) && $image['registry'] !== '' ? $image['registry'] : null;
        $repository = is_string($image['repository'] ?? null) && $image['repository'] !== '' ? $image['repository'] : null;
        if ($registry === null || $repository === null) {
            return null;
        }
        $digest = is_string($image['digest'] ?? null) && $image['digest'] !== '' ? $image['digest'] : null;
        if ($digest !== null) {
            return "{$registry}/{$repository}@{$digest}";
        }
        $tag = is_string($image['tag'] ?? null) && $image['tag'] !== '' ? $image['tag'] : null;

        return $tag !== null ? "{$registry}/{$repository}:{$tag}" : null;
    }

    private static function requireAppName(string $app): void
    {
        if ($app !== trim($app) || preg_match('/^[a-z0-9][a-z0-9-]{0,62}$/D', $app) !== 1) {
            throw new RuntimeException('A valid Fly app name is required');
        }
    }

    private static function requireMachineId(string $id): void
    {
        if (strlen($id) !== 14 || preg_match('/^[0-9a-f]{14}$/D', $id) !== 1) {
            throw new RuntimeException('unexpected machine id from flyctl');
        }
    }

    /**
     * @param  Closure(list<string>): array{status:?int,stdout:string,stderr?:string}  $run
     * @param  list<string>  $args
     */
    private static function machineCommand(Closure $run, array $args): string
    {
        $result = $run($args);
        if (($result['status'] ?? null) !== 0) {
            $status = isset($result['status']) ? (string) $result['status'] : 'unknown';
            $a0 = $args[0] ?? '';
            $a1 = $args[1] ?? '';
            throw new RuntimeException("flyctl {$a0} {$a1} failed (exit {$status})");
        }

        return $result['stdout'];
    }
}
