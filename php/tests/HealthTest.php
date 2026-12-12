<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Core\Monitoring;
use Molecule\Providers\DefaultBalancer;
use Molecule\Providers\DefaultMonitoring;
use Molecule\Providers\MemoryCache;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class HealthTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(): array
    {
        $node = new Process(['node', __DIR__.'/published/health.mjs'], null, ['LOG_LEVEL' => 'silent']);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_balancer(): void
    {
        $cases = $this->reference()['actions'];
        self::assertCount(41, $cases);
        $clock = 0;
        $provider = new DefaultBalancer(100, static function () use (&$clock): int {
            return $clock;
        });
        foreach ($cases as $case) {
            $clock = $case['clock'];
            $op = $case['op'];
            try {
                $actual = $provider->$op(...$case['args']);
            } catch (\RuntimeException $e) {
                self::assertSame($case['error'] ?? null, $e->getMessage());

                continue;
            }
            self::assertArrayHasKey('result', $case);
            self::assertSame($case['result'], $actual);
        }
    }

    public function test_monitoring(): void
    {
        $ref = $this->reference();
        $registry = new Bonds;
        $monitor = new Monitoring($registry, new Client(['handler' => new MockHandler([new Response(200), new Response(403), new Response(201)])]));
        self::assertSame($ref['optional'], $monitor->getOptionalProvider());
        try {
            $monitor->getProvider();
            self::fail('Missing provider must throw');
        } catch (\LogicException $e) {
            self::assertSame($ref['missing'], $e->getMessage());
        }
        $results = [];
        $collect = static function (array $check) use (&$results): void {
            $results[] = ['name' => $check['name'], 'category' => $check['category']] + $check['check']();
        };
        foreach ([false, true] as $active) {
            if ($active) {
                $registry->bond('database', new \PDO('sqlite::memory:'));
                $registry->bond('cache', new MemoryCache);
            }
            $collect($monitor->createDatabaseCheck());
            $collect($monitor->createCacheCheck());
            $collect($monitor->createBondCheck('database'));
        }
        foreach ([200, 403, 201] as $status) {
            $collect($monitor->createHttpCheck('https://status.example.test', $status === 201 ? ['expectedStatus' => 201] : []));
        }
        self::assertCount(count($ref['core']), $results);
        foreach ($results as $i => $result) {
            $expected = $ref['core'][$i];
            if (isset($expected['latencyMs'])) {
                self::assertIsInt($result['latencyMs']);
                self::assertGreaterThanOrEqual(0, $result['latencyMs']);
                unset($expected['latencyMs'],$result['latencyMs']);
            }
            self::assertSame($expected, $result);
        }
    }

    public function test_monitoring_default(): void
    {
        $ref = $this->reference();
        $registry = new Bonds;
        $registry->bond('logger', $this->createStub(LogWriter::class));
        $monitor = new Monitoring($registry);
        $provider = new DefaultMonitoring($registry, 20);
        $monitor->setProvider($provider);
        self::assertTrue($monitor->hasProvider());
        self::assertSame($ref['before'], $monitor->getLatest());
        $run = static function (int $i) use ($ref, $provider, $monitor): void {
            $report = $monitor->runAll();
            self::assertSame($report, $monitor->getLatest());
            self::assertSame($ref['runs'][$i]['names'], $provider->getRegisteredChecks());
            $expected = $ref['runs'][$i]['report'];
            self::assertEqualsWithDelta(strtotime($expected['timestamp']), strtotime($report['timestamp']), 30);
            unset($expected['timestamp'],$report['timestamp']);
            foreach ($expected['checks'] as $name => $entry) {
                $actual = $report['checks'][$name];
                self::assertEqualsWithDelta(strtotime($entry['checkedAt']), strtotime($actual['checkedAt']), 30);
                self::assertGreaterThanOrEqual(0, $actual['latencyMs']);
                if ($name === 'mail') {
                    self::assertSame(5, $actual['latencyMs']);
                }
                if ($name === 'hang') {
                    self::assertGreaterThanOrEqual(20, $actual['latencyMs']);
                }
                foreach (['latencyMs', 'checkedAt'] as $key) {
                    unset($expected['checks'][$name][$key],$report['checks'][$name][$key]);
                }
            }
            self::assertSame($expected, $report);
        };
        $run(0);
        $provider->register($monitor->createCustomCheck('mail', fn () => ['status' => 'degraded', 'latencyMs' => 5, 'message' => 'slow']));
        $provider->register($monitor->createCustomCheck('worker', fn () => throw new \RuntimeException('queue offline')));
        $run(1);
        $provider->register($monitor->createCustomCheck('worker', fn () => ['status' => 'operational']));
        $run(2);
        self::assertSame($ref['removed'], [$provider->deregister('mail'), $provider->deregister('mail')]);
        $run(3);
        $provider->register($monitor->createCustomCheck('hang', static function (): array {
            usleep(30000);

            return ['status' => 'operational'];
        }));
        $run(4);
    }
}
