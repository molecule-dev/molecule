<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Providers\CloudflareScheduler;
use Molecule\Providers\DefaultScheduler;
use Molecule\Providers\PostgresLeadership;
use Molecule\Providers\PostgresScheduler;
use Molecule\Providers\PostgresTaskLock;
use PHPUnit\Framework\TestCase;
use Revolt\EventLoop;
use Symfony\Component\Process\Process;

final class SchedulerTest extends TestCase
{
    private static int $lockId;

    /** @return array<string,mixed> */
    private function reference(): array
    {
        static $ref;
        if ($ref === null) {
            self::$lockId = random_int(1000000, 2000000000);
            $proc = new Process(['node', __DIR__.'/published/scheduling.mjs', (string) self::$lockId], null, ['LOG_LEVEL' => 'silent']);
            $ref = json_decode($proc->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        }

        return $ref;
    }

    private function pause(int $ms): void
    {
        $token = EventLoop::getSuspension();
        EventLoop::delay($ms / 1000, static fn () => $token->resume());
        $token->suspend();
    }

    /** @param list<array<string,mixed>> $rows
     * @return list<array<string,mixed>> */
    private function normalize(array $rows): array
    {
        foreach ($rows as &$row) {
            foreach (['lastRunAt', 'nextRunAt', 'lastSuccessAt'] as $key) {
                if ($row[$key] !== null) {
                    self::assertMatchesRegularExpression('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/D', $row[$key]);
                }
                $row[$key] = (bool) $row[$key];
            }
            if ($row['durationMs'] !== null) {
                self::assertGreaterThanOrEqual(0, $row['durationMs']);
            }
            $row['durationMs'] = $row['durationMs'] !== null;
        }

        return $rows;
    }

    public function test_default(): void
    {
        $this->exercise(new DefaultScheduler(0), 'local');
    }

    public function test_cloudflare(): void
    {
        $this->exercise(new CloudflareScheduler(true), 'edge');
    }

    private function exercise(DefaultScheduler|CloudflareScheduler $scheduler, string $kind): void
    {
        $steps = [];
        if ($scheduler instanceof CloudflareScheduler) {
            $steps[] = $scheduler->runDueTasks();
        } else {
            try {
                new DefaultScheduler(-1);
            } catch (\RangeException $e) {
                $steps[] = $e->getMessage();
            }
            try {
                $scheduler->schedule(['name' => 'sync', 'handler' => static fn () => null, 'intervalMs' => 0]);
            } catch (\RangeException $e) {
                $steps[] = $e->getMessage();
            }
        }
        $task = ['handler' => static fn () => null, 'intervalMs' => 60000];
        $scheduler->schedule(['name' => 'disabled', 'enabled' => false] + $task);
        $scheduler->schedule(['name' => 'sync'] + $task);
        $scheduler->schedule(['name' => 'broken', 'handler' => static fn () => throw new \RuntimeException('unavailable'), 'intervalMs' => 60000]);
        $steps[] = $scheduler->getStatus('missing');
        $steps[] = $this->normalize($scheduler->getAllStatuses());
        $scheduler->start();
        $scheduler->start();
        if ($scheduler instanceof CloudflareScheduler) {
            $steps[] = $this->normalize($scheduler->runDueTasks());
            $steps[] = $this->normalize($scheduler->runDueTasks());
        } else {
            $this->pause(35);
        }
        $steps[] = $this->normalize($scheduler->getAllStatuses());
        $scheduler->stop();
        $steps[] = $this->normalize($scheduler->getAllStatuses());
        $steps[] = $scheduler->unschedule('sync');
        $steps[] = $scheduler->unschedule('sync');
        $scheduler->schedule(['name' => 'broken', 'enabled' => false] + $task);
        $steps[] = $this->normalize($scheduler->getAllStatuses());
        self::assertSame($this->reference()[$kind], $steps);
    }

    private function url(): string
    {
        $url = getenv('MOLECULE_TEST_POSTGRESQL_URL');
        if (! $url) {
            self::markTestSkipped('Requires PostgreSQL');
        }
        self::assertSame('127.0.0.1', parse_url($url, PHP_URL_HOST));

        return $url;
    }

    public function test_postgresql(): void
    {
        $url = $this->url();
        $ref = $this->reference()['pg'];
        $a = new PostgresTaskLock($url, self::$lockId);
        $b = new PostgresTaskLock($url, self::$lockId);
        $name = 'nightly-🔥';
        $values = [$name, PostgresTaskLock::advisoryKeyForTask($name)];
        $noop = static fn () => null;
        try {
            self::assertTrue($a->runExclusive($name, static function () use (&$values, $a, $b, $name, $noop): void {
                $values[] = $b->runExclusive($name, $noop);
                $values[] = $a->runExclusive($name, $noop);
            }));
            $values[] = $b->runExclusive($name, $noop);
            self::assertTrue($a->runExclusive($name, $noop, ['holdMs' => 60000]));
            $values[] = $b->runExclusive($name, $noop);
        } finally {
            $a->close();
            $b->close();
        }
        $s = new PostgresScheduler(0, $url, self::$lockId);
        $s->schedule(['name' => 'sync', 'intervalMs' => 60000, 'handler' => $noop]);
        $s->start();
        $this->pause(100);
        $statuses = $this->normalize($s->getAllStatuses());
        $values[] = $statuses;
        $s->stop();
        self::assertSame(1, $statuses[0]['totalRuns']);
        self::assertSame($ref, $values);
    }

    public function test_leadership(): void
    {
        $url = $this->url();
        $ref = $this->reference()['leadership'];
        $a = new PostgresLeadership($url, self::$lockId, 60);
        $b = new PostgresLeadership($url, self::$lockId, 60);
        $snap = static fn () => [$a->state(), $a->isLeader(), $b->state(), $b->isLeader()];
        $states = [$snap()];
        $acquired = 0;
        $callback = ['onAcquired' => static function () use (&$acquired): void {
            $acquired++;
        }];
        try {
            $a->acquire($callback);
            $b->acquire($callback);
            self::assertTrue($a->isLeader());
            self::assertFalse($b->isLeader());
            $states[] = $snap();
            $a->release();
            for ($i = 0; $i < 100 && $b->state() !== 'leader'; $i++) {
                $this->pause(20);
            }
            $states[] = $snap();
        } finally {
            $a->release();
            $b->release();
        }
        $states[] = $snap();
        self::assertSame(2, $acquired);
        self::assertSame($ref, $states);
    }
}
