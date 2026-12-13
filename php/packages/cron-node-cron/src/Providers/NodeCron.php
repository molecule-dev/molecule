<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Cron\CronExpression;
use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Ramsey\Uuid\Uuid;
use RuntimeException;
use Throwable;

/**
 * In-process cron provider matching `@molecule/api-cron-node-cron`.
 */
final class NodeCron
{
    private readonly ?string $timezone;

    private readonly ?LogWriter $logger;

    /**
     * @var array<string,array{
     *   id:string,
     *   name:string,
     *   cron:string,
     *   handler:callable,
     *   status:string,
     *   lastRun:?string,
     *   runCount:int,
     *   maxRuns:?int,
     *   timezone:?string,
     *   startDate:?DateTimeImmutable,
     *   endDate:?DateTimeImmutable,
     *   noOverlap:bool,
     *   running:bool
     * }>
     */
    private array $jobs = [];

    /** @param array{timezone?:string} $config */
    public function __construct(array $config = [], ?Bonds $bonds = null)
    {
        $this->timezone = $config['timezone'] ?? null;
        $this->logger = $bonds?->getLogger();
    }

    public static function validateExpression(string $expression): bool
    {
        $trimmed = trim($expression);
        if ($trimmed === '') {
            return false;
        }
        $parts = preg_split('/\s+/', $trimmed);
        if (! is_array($parts)) {
            return false;
        }
        if (count($parts) === 5) {
            return CronExpression::isValidExpression($trimmed);
        }
        if (count($parts) === 6) {
            return self::validateSecondsField($parts[0])
                && CronExpression::isValidExpression(implode(' ', array_slice($parts, 1)));
        }
        if (count($parts) === 1 && str_starts_with($trimmed, '@')) {
            return CronExpression::isValidExpression($trimmed);
        }

        return false;
    }

    /**
     * @param  array{timezone?:string,runOnInit?:bool,maxRuns?:int,startDate?:string|DateTimeImmutable,endDate?:string|DateTimeImmutable,noOverlap?:bool}|null  $options
     */
    public function schedule(string $name, string $cronExpression, callable $handler, ?array $options = null): string
    {
        if (! self::validateExpression($cronExpression)) {
            throw new RuntimeException(
                "Invalid cron expression for job '{$name}': \"{$cronExpression}\". ".
                "Expected 5 or 6 space-separated fields (e.g. '0 3 * * *' or '*/10 * * * * *').",
            );
        }

        $id = Uuid::uuid4()->toString();
        $timezone = $options['timezone'] ?? $this->timezone;
        $startDate = isset($options['startDate']) ? self::toDateTime($options['startDate']) : null;
        $endDate = isset($options['endDate']) ? self::toDateTime($options['endDate']) : null;

        $this->jobs[$id] = [
            'id' => $id,
            'name' => $name,
            'cron' => $cronExpression,
            'handler' => $handler,
            'status' => 'active',
            'lastRun' => null,
            'runCount' => 0,
            'maxRuns' => $options['maxRuns'] ?? null,
            'timezone' => $timezone,
            'startDate' => $startDate,
            'endDate' => $endDate,
            'noOverlap' => (bool) ($options['noOverlap'] ?? false),
            'running' => false,
        ];

        if (($options['runOnInit'] ?? false) === true) {
            $this->tick($id);
        }

        return $id;
    }

    public function cancel(string $jobId): void
    {
        if (! isset($this->jobs[$jobId])) {
            throw new RuntimeException("Cron job not found: {$jobId}");
        }
        unset($this->jobs[$jobId]);
    }

    /**
     * @return list<array{id:string,name:string,cron:string,status:string,runCount:int,lastRun?:string,nextRun?:string}>
     */
    public function list(): array
    {
        $result = [];
        foreach ($this->jobs as $record) {
            $entry = [
                'id' => $record['id'],
                'name' => $record['name'],
                'cron' => $record['cron'],
                'status' => $record['status'],
                'runCount' => $record['runCount'],
            ];
            if ($record['lastRun'] !== null) {
                $entry['lastRun'] = $record['lastRun'];
            }
            if ($record['status'] === 'active') {
                $entry['nextRun'] = self::computeNextRun($record['cron'], $record['timezone']);
            }
            $result[] = $entry;
        }

        return $result;
    }

    public function pause(string $jobId): void
    {
        if (! isset($this->jobs[$jobId])) {
            throw new RuntimeException("Cron job not found: {$jobId}");
        }
        $this->jobs[$jobId]['status'] = 'paused';
    }

    public function resume(string $jobId): void
    {
        if (! isset($this->jobs[$jobId])) {
            throw new RuntimeException("Cron job not found: {$jobId}");
        }
        $record = &$this->jobs[$jobId];
        if ($record['maxRuns'] !== null && $record['runCount'] >= $record['maxRuns']) {
            $record['status'] = 'completed';

            return;
        }
        $record['status'] = 'active';
    }

    public function runNow(string $jobId): void
    {
        if (! isset($this->jobs[$jobId])) {
            throw new RuntimeException("Cron job not found: {$jobId}");
        }
        $record = &$this->jobs[$jobId];
        if ($record['maxRuns'] !== null && $record['runCount'] >= $record['maxRuns']) {
            throw new RuntimeException("Cron job {$jobId} reached its execution limit.");
        }
        $record['runCount']++;
        $record['lastRun'] = self::nowIso();
        try {
            ($record['handler'])();
        } finally {
            if ($record['maxRuns'] !== null && $record['runCount'] >= $record['maxRuns']) {
                $record['status'] = 'completed';
            }
        }
    }

    public function tick(string $jobId, ?DateTimeImmutable $now = null): void
    {
        if (! isset($this->jobs[$jobId])) {
            return;
        }
        $record = &$this->jobs[$jobId];
        if ($record['status'] !== 'active' || ($record['maxRuns'] !== null && $record['runCount'] >= $record['maxRuns'])) {
            return;
        }
        $current = $now ?? new DateTimeImmutable('now', new DateTimeZone('UTC'));
        if ($record['startDate'] !== null && $current < $record['startDate']) {
            return;
        }
        if ($record['endDate'] !== null && $current > $record['endDate']) {
            $record['status'] = 'completed';

            return;
        }
        if ($record['noOverlap'] && $record['running']) {
            return;
        }

        $record['running'] = true;
        $record['runCount']++;
        $record['lastRun'] = $current->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');

        try {
            ($record['handler'])();
        } catch (Throwable $error) {
            $this->logger?->error('Cron job handler threw — job stays scheduled for its next tick', [
                'error' => $error->getMessage(),
                'jobId' => $record['id'],
                'name' => $record['name'],
            ]);
        } finally {
            $record['running'] = false;
        }

        if ($record['maxRuns'] !== null && $record['runCount'] >= $record['maxRuns']) {
            $record['status'] = 'completed';
        }
    }

    public function close(): void
    {
        $this->jobs = [];
    }

    private static function validateSecondsField(string $field): bool
    {
        foreach (explode(',', $field) as $segment) {
            if ($segment === '') {
                return false;
            }
            $stepParts = explode('/', $segment);
            if (count($stepParts) > 2) {
                return false;
            }
            if (count($stepParts) === 2) {
                if (! ctype_digit($stepParts[1]) || (int) $stepParts[1] < 1 || (int) $stepParts[1] > 59) {
                    return false;
                }
            }
            $range = $stepParts[0];
            if ($range === '*') {
                continue;
            }
            $bounds = explode('-', $range);
            if (count($bounds) > 2) {
                return false;
            }
            foreach ($bounds as $bound) {
                if (! ctype_digit($bound) || (int) $bound < 0 || (int) $bound > 59) {
                    return false;
                }
            }
            if (count($bounds) === 2 && (int) $bounds[0] > (int) $bounds[1]) {
                return false;
            }
        }

        return true;
    }

    private static function computeNextRun(string $cron, ?string $timezone): string
    {
        $tz = new DateTimeZone($timezone ?? 'UTC');
        $now = new DateTimeImmutable('now', $tz);
        $parts = preg_split('/\s+/', trim($cron)) ?: [];
        if (count($parts) === 6) {
            $expr5 = implode(' ', array_slice($parts, 1));
            $expr = new CronExpression($expr5);
            $next = DateTimeImmutable::createFromMutable($expr->getNextRunDate($now, 0, false, $tz->getName()));

            return $next->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
        }
        $expr = new CronExpression($cron);
        $next = DateTimeImmutable::createFromMutable($expr->getNextRunDate($now, 0, false, $tz->getName()));

        return $next->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }

    private static function toDateTime(string|DateTimeImmutable $value): DateTimeImmutable
    {
        if ($value instanceof DateTimeImmutable) {
            return $value->setTimezone(new DateTimeZone('UTC'));
        }

        return (new DateTimeImmutable($value))->setTimezone(new DateTimeZone('UTC'));
    }

    private static function nowIso(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
