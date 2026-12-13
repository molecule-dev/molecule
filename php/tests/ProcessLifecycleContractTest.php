<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Request;
use LogicException;
use Molecule\Bonds;
use Molecule\Core\ProcessLifecycle;
use Molecule\Providers\ExpressLifecycleHttp;
use Molecule\Providers\ExpressProcessLifecycle;
use Molecule\Providers\GracefulShutdown;
use Molecule\Providers\WarmupGate;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Process\Process;

final class ProcessLifecycleContractTest extends TestCase
{
    /** @var array<string,mixed>|null */
    private static ?array $ref = null;

    /** @return array<string,mixed> */
    private static function ref(): array
    {
        if (self::$ref === null) {
            $process = new Process(['node', __DIR__.'/published/process-lifecycle-contract.mjs']);
            /** @var array<string,mixed> $decoded */
            $decoded = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            self::$ref = $decoded;
        }

        return self::$ref;
    }

    public function test_process_lifecycle_core(): void
    {
        $ref = self::ref()['core'];

        $bonds = new Bonds;
        $core = new ProcessLifecycle($bonds);

        self::assertSame($ref['initialHas'], $core->hasProvider());
        try {
            $core->getProvider();
            self::fail('Expected unbonded error');
        } catch (LogicException $e) {
            self::assertSame($ref['missingErr'], $e->getMessage());
        }

        $cancelBefore = $core->registerReadinessCheck(['name' => 'cancelled-early', 'check' => static fn (): bool => true]);
        $cancelBefore();
        $core->registerReadinessCheck(['name' => 'db', 'check' => static fn (): array => ['ok' => true, 'detail' => 'connected']]);
        $core->registerLivenessCheck(['name' => 'loop', 'check' => static fn (): bool => true]);

        $hookEvents = [];
        $core->registerWarmupStep(['name' => 'preload', 'run' => static function () use (&$hookEvents): void {
            $hookEvents[] = 'warmup';
        }]);
        $core->registerDrainHook(['name' => 'checkpoint', 'run' => static function (?string $r) use (&$hookEvents): void {
            $hookEvents[] = "drain:{$r}";
        }]);
        $core->registerShutdownHook(['name' => 'pool', 'run' => static function () use (&$hookEvents): void {
            $hookEvents[] = 'shutdown';
        }]);

        $clock = 1000;
        $provider = new ExpressProcessLifecycle(['now' => static function () use (&$clock): int {
            return $clock;
        }, 'consecutiveReadyPasses' => 1]);
        $core->setProvider($provider);
        $provider->markReady();

        $release = $core->beginRequest();
        $inFlightWhile = $core->inFlightRequests();
        $release();
        $release();

        $warmReport = $core->runWarmup();
        $readyReport = $core->isReady();
        $liveReport = $core->isLive();
        $core->startDraining('SIGTERM');
        $drainingNow = $core->isDraining();
        $drainReports = $core->runDrainHooks('SIGTERM');
        $shutdownReport = $core->runShutdownHooks('SIGTERM');

        self::assertSame($ref['summary'], [
            'hasAfter' => $core->hasProvider(),
            'inFlightWhile' => $inFlightWhile,
            'inFlightAfter' => $core->inFlightRequests(),
            'isWarm' => $core->isWarm(),
            'warmReport' => $warmReport,
            'readyReport' => $readyReport,
            'liveReport' => $liveReport,
            'drainingNow' => $drainingNow,
            'drainReports' => $drainReports,
            'shutdownReport' => $shutdownReport,
            'hookEvents' => $hookEvents,
        ]);

        $core->resetRegistrationsForTests();
    }

    public function test_process_lifecycle_express(): void
    {
        $ref = self::ref()['express'];

        $t = 5000;
        $now = static function () use (&$t): int {
            return $t;
        };
        $logs = [];
        $captureLogger = new class($logs)
        {
            /** @param list<string> $logs */
            public function __construct(private array &$logs) {}

            public function info(string $m): void
            {
                $this->logs[] = "info:{$m}";
            }

            public function warn(string $m): void
            {
                $this->logs[] = "warn:{$m}";
            }

            public function error(string $m): void
            {
                $this->logs[] = "error:{$m}";
            }

            public function debug(string $m): void {}
        };

        // 1. WarmupGate standalone
        $gate = new WarmupGate(['consecutivePasses' => 2, 'now' => $now, 'logger' => $captureLogger]);
        $gate->registerStep(['name' => 'ok-step', 'run' => static function (): void {}]);
        $gate->registerStep(['name' => 'fail-step', 'run' => static function (): void {
            throw new RuntimeException('preload boom');
        }]);
        $preObserve = $gate->observe(true);
        $gateReport1 = $gate->run();
        $gateReport2 = $gate->run();

        self::assertSame($ref['warmupGate'], [
            'preObserve' => $preObserve,
            'settled' => $gate->isSettled(),
            'gateReport1' => $gateReport1,
            'sameReport' => json_encode($gateReport1) === json_encode($gateReport2),
            'observations' => [
                $gate->observe(true),
                $gate->observe(true),
                $gate->observe(false),
                $gate->observe(true),
                $gate->observe(true),
            ],
        ]);

        // 2. Lifecycle state machine + checks + hook ordering
        $t = 10000;
        $lp = new ExpressProcessLifecycle(['now' => $now, 'consecutiveReadyPasses' => 2, 'logger' => $captureLogger]);
        $unregOld = $lp->registerReadinessCheck(['name' => 'cache', 'check' => static fn (): bool => false]);
        $lp->registerReadinessCheck(['name' => 'cache', 'check' => static fn (): array => ['ok' => true, 'detail' => 'warm']]);
        $unregOld();
        $lp->registerReadinessCheck(['name' => 'optional-metrics', 'critical' => false, 'check' => static function (): never {
            throw new RuntimeException('metrics offline');
        }]);
        $lp->registerLivenessCheck(['name' => 'heartbeat', 'check' => static fn (): bool => true]);

        $readyBeforeMark = $lp->isReady();
        $lp->markReady();
        $lp->runWarmup();
        $readyPass1 = $lp->isReady();
        $readyPass2 = $lp->isReady();

        $lp->startDraining('SIGINT');
        $readyDraining = $lp->isReady();
        $liveDraining = $lp->isLive();

        $order = [];
        $lp->registerShutdownHook(['name' => 'second', 'order' => 10, 'run' => static function () use (&$order): void {
            $order[] = 'second';
        }]);
        $lp->registerShutdownHook(['name' => 'first-a', 'order' => 0, 'run' => static function () use (&$order): void {
            $order[] = 'first-a';
        }]);
        $lp->registerShutdownHook(['name' => 'first-b', 'order' => 0, 'run' => static function () use (&$order): void {
            $order[] = 'first-b';
            throw new RuntimeException('close failed');
        }]);
        $lp->registerShutdownHook(['name' => 'last', 'order' => 20, 'run' => static function () use (&$order): void {
            $order[] = 'last';
        }]);
        $shut1 = $lp->runShutdownHooks('SIGINT');
        $shut2 = $lp->runShutdownHooks('SIGTERM');
        $liveStopped = $lp->isLive();

        self::assertSame($ref['lifecycle'], [
            'readyBeforeMark' => $readyBeforeMark,
            'readyPass1' => $readyPass1,
            'readyPass2' => $readyPass2,
            'readyDraining' => $readyDraining,
            'liveDraining' => $liveDraining,
            'order' => $order,
            'shut1' => $shut1,
            'shutSame' => json_encode($shut1) === json_encode($shut2),
            'liveStopped' => $liveStopped,
        ]);

        // 3. Shutdown helpers & graceful stop sequence
        $bonds = new Bonds;
        $bonds->bond('config', new class
        {
            public function get(string $k): ?string
            {
                return $k === 'SHUTDOWN_TIMEOUT_MS' ? '15000' : null;
            }
        });

        self::assertSame($ref['helpers'], [
            'fromConfig' => GracefulShutdown::resolveLifecycleNumber('SHUTDOWN_TIMEOUT_MS', 25000, $bonds, []),
            'missingNum' => GracefulShutdown::readLifecycleNumber('UNSET_KEY_XYZ', $bonds, []),
            'derived0' => GracefulShutdown::derivedFlipWaitMs([]),
            'derived30s' => GracefulShutdown::derivedFlipWaitMs(['intervalMs' => 30000, 'timeoutMs' => 5000]),
            'resolvedExplicit' => GracefulShutdown::resolveFlipWaitMs(['flipWaitMs' => 1234], $bonds, []),
            'resolvedDerived' => GracefulShutdown::resolveFlipWaitMs(['declaration' => ['intervalMs' => 10000, 'timeoutMs' => 2000]], $bonds, []),
            'mismatchWarn' => GracefulShutdown::checkHealthcheckConsistency(['declaration' => ['intervalMs' => 30000, 'timeoutMs' => 5000], 'flipWaitMs' => 5000]),
            'mismatchOk' => GracefulShutdown::checkHealthcheckConsistency(['declaration' => ['intervalMs' => 10000, 'timeoutMs' => 2000], 'flipWaitMs' => 25000]),
        ]);

        $serverCalls = [];
        $exitCodes = [];
        $shutdownLp = new ExpressProcessLifecycle(['now' => $now, 'logger' => $captureLogger]);
        $shutdownLp->markReady();
        $shutdownLp->registerDrainHook(['name' => 'd1', 'run' => static function (?string $sig) use (&$serverCalls): void {
            $serverCalls[] = "drain:{$sig}";
        }]);
        $shutdownLp->registerShutdownHook(['name' => 's1', 'run' => static function () use (&$serverCalls): void {
            $serverCalls[] = 'shutdown:s1';
        }]);
        $gs = GracefulShutdown::install([
            'server' => new class($serverCalls)
            {
                /** @param list<string> $calls */
                public function __construct(private array &$calls) {}

                public function close(?callable $cb = null): void
                {
                    $this->calls[] = 'server.close';
                    if ($cb !== null) {
                        $cb();
                    }
                }

                public function closeIdleConnections(): void
                {
                    $this->calls[] = 'server.closeIdle';
                }

                public function closeAllConnections(): void
                {
                    $this->calls[] = 'server.closeAll';
                }
            },
            'provider' => $shutdownLp,
            'flipWaitMs' => 0,
            'drainTimeoutMs' => 50,
            'signals' => [],
            'exit' => static function (int $code) use (&$exitCodes): void {
                $exitCodes[] = $code;
            },
            'logger' => $captureLogger,
            'bonds' => $bonds,
            'environment' => [],
        ]);
        $gs->stop('SIGTERM');
        $gs->stop('SIGTERM');
        $gs->uninstall();

        $httpResp = new Response;
        ExpressLifecycleHttp::applyDrainingResponseHeaders($shutdownLp, $httpResp, ['Fly-Replay' => 'elsewhere=true']);
        self::assertSame($ref['shutdown'], [
            'serverCalls' => $serverCalls,
            'exitCodes' => $exitCodes,
            'drainingHeaders' => [
                'Fly-Replay' => $httpResp->headers->get('Fly-Replay'),
                'Connection' => $httpResp->headers->get('Connection'),
            ],
        ]);

        // 4. ExpressLifecycleHttp middleware & readiness/liveness HTTP responses
        $httpLp = new ExpressProcessLifecycle(['now' => $now, 'consecutiveReadyPasses' => 1]);
        $httpLp->markReady();
        $mw = ExpressLifecycleHttp::createLifecycleMiddleware($httpLp);
        $seenDuring = 0;
        $mw(Request::create('/api/items', 'GET'), static function () use ($httpLp, &$seenDuring): Response {
            $seenDuring = $httpLp->inFlightRequests();

            return new Response('ok', 200);
        });
        self::assertSame(1, $seenDuring);
        self::assertSame(0, $httpLp->inFlightRequests());

        $readyResp = ExpressLifecycleHttp::readinessResponse($httpLp, Request::create('/health/ready', 'GET'));
        self::assertSame(200, $readyResp->getStatusCode());
        self::assertTrue($readyResp->headers->hasCacheControlDirective('no-store'));

        $httpLp->startDraining('SIGTERM');
        $drainingReady = ExpressLifecycleHttp::readinessResponse(
            $httpLp,
            Request::create('/health/ready', 'GET'),
            static fn (): array => ['Fly-Replay' => 'elsewhere=true'],
        );
        self::assertSame(503, $drainingReady->getStatusCode());
        self::assertSame('elsewhere=true', $drainingReady->headers->get('Fly-Replay'));
        self::assertSame('close', $drainingReady->headers->get('Connection'));

        $liveWhileDraining = ExpressLifecycleHttp::livenessResponse($httpLp);
        self::assertSame(200, $liveWhileDraining->getStatusCode());
    }
}
