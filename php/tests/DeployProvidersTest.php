<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\DefaultDeployRollout;
use Molecule\Providers\FlyDeployRollout;
use Molecule\Providers\RolloutAbortedError;
use Molecule\Providers\S3DeployTarget;
use Molecule\Providers\S3DeployTargetError;
use Molecule\Providers\SandboxDeployRollout;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use RuntimeException;
use Symfony\Component\Process\Process;

final class DeployProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/deploy-providers.mjs', $kind]);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_deploy_rollout_default(): void
    {
        $ref = $this->reference('deploy-rollout-default');
        $rollout = new DefaultDeployRollout;
        $events = [];
        $clock = 1000;
        $now = static function () use (&$clock): int {
            return $clock;
        };
        $sleep = static function (int $ms) use (&$clock): void {
            $clock += $ms;
        };

        $probeCount = 0;
        $gtsOutcome = $rollout->run([
            'provider' => [
                'name' => 'fake',
                'create' => static function (int $i) use (&$events): array {
                    $inst = ['id' => "new-{$i}", 'upstreamUrl' => "http://new-{$i}"];
                    $events[] = "create:{$inst['id']}";

                    return $inst;
                },
                'waitReady' => static function (array $inst) use (&$events): bool {
                    $events[] = "waitReady:{$inst['id']}";

                    return true;
                },
                'join' => static function (array $inst) use (&$events): void {
                    $events[] = "join:{$inst['id']}";
                },
                'leave' => static function (array $inst) use (&$events): void {
                    $events[] = "leave:{$inst['id']}";
                },
                'drain' => static function (array $inst, int $ms) use (&$events): void {
                    $events[] = "drain:{$inst['id']}:{$ms}";
                },
                'destroy' => static function (array $inst) use (&$events): void {
                    $events[] = "destroy:{$inst['id']}";
                },
                'isServing' => static function () use (&$probeCount): bool {
                    $probeCount++;

                    return true;
                },
            ],
            'current' => [['id' => 'old-1', 'upstreamUrl' => 'http://old-1']],
            'primaryServing' => true,
            'policy' => ['replicas' => 2, 'soakMs' => 4000, 'soakProbeMs' => 2000, 'drainMs' => 5000],
            'now' => $now,
            'sleep' => $sleep,
        ]);

        $ipEvents = [];
        $ipAbort = null;
        try {
            $rollout->runInPlace([
                'machines' => [['id' => 'm1'], ['id' => 'm2']],
                'probeServing' => static fn (): bool => true,
                'apply' => static function (array $m) use (&$ipEvents): void {
                    $ipEvents[] = "apply:{$m['id']}";
                    if ($m['id'] === 'm2') {
                        throw new RuntimeException('boom');
                    }
                },
                'rollback' => static function (array $m) use (&$ipEvents): void {
                    $ipEvents[] = "rollback:{$m['id']}";
                },
                'policy' => ['minHealthy' => 1],
                'now' => $now,
                'sleep' => $sleep,
            ]);
        } catch (RolloutAbortedError $e) {
            $ipAbort = [
                'errorKey' => $e->errorKey,
                'role' => $e->role,
                'failed' => $e->failed,
                'rolledBack' => $e->rolledBack,
                'message' => $e->getMessage(),
            ];
        }

        self::assertSame($ref['name'], $rollout->name);
        self::assertSame($ref['policy'], DefaultDeployRollout::resolveRolloutPolicy(['maxUnavailable' => 1, 'soakMs' => 10000], 3));
        self::assertSame($ref['desc'], DefaultDeployRollout::describeRolloutResult($gtsOutcome, 2));
        self::assertSame($ref['descOne'], DefaultDeployRollout::describeRolloutResult($gtsOutcome, 1));
        self::assertSame($ref['gtsOutcome'], $gtsOutcome);
        self::assertSame($ref['events'], $events);
        self::assertSame($ref['probeCount'], $probeCount);
        self::assertSame($ref['ipEvents'], $ipEvents);
        self::assertSame($ref['ipAbort'], $ipAbort);
    }

    public function test_deploy_rollout_fly(): void
    {
        $ref = $this->reference('deploy-rollout-fly');
        $rawList = json_encode([
            [
                'id' => '148ed12345abcd',
                'state' => 'started',
                'instance_id' => '01J1',
                'config' => [
                    'image' => 'registry.fly.io/my-app:v1',
                    'services' => [['checks' => [['grace_period' => '15s'], ['grace_period' => '1m30s']]]],
                ],
            ],
            [
                'id' => '248ed12345abce',
                'state' => 'started',
                'version' => '01J2',
                'image_ref' => ['registry' => 'registry.fly.io', 'repository' => 'my-app', 'tag' => 'v1'],
            ],
        ], JSON_THROW_ON_ERROR);
        $machines = FlyDeployRollout::parseFlyMachineList($rawList);
        $homo = FlyDeployRollout::assertHomogeneousFlyMachines($machines, ['appName' => 'my-app']);

        $flyCalls = [];
        $restartPoll = 0;
        $run = static function (array $args) use (&$flyCalls, &$restartPoll): array {
            $flyCalls[] = $args;
            if ($args[0] === 'machine' && $args[1] === 'list') {
                $restartPoll++;
                $state = $restartPoll === 1 ? 'stopped' : 'started';

                return [
                    'status' => 0,
                    'stdout' => json_encode([['id' => '148ed12345abcd', 'state' => $state, 'instance_id' => '01J1', 'config' => ['image' => 'registry.fly.io/my-app:v1']]], JSON_THROW_ON_ERROR),
                    'stderr' => '',
                ];
            }

            return ['status' => 0, 'stdout' => '', 'stderr' => ''];
        };
        $restarted = FlyDeployRollout::restartFlyMachine(['app' => 'my-app', 'run' => $run, 'restartBudgetMs' => 5000, 'pollMs' => 1], '148ed12345abcd');

        $instCalls = [];
        $instRun = static function (array $args) use (&$instCalls): array {
            $instCalls[] = $args;
            if ($args[0] === 'machine' && $args[1] === 'list') {
                return ['status' => 0, 'stdout' => json_encode([['id' => '148ed12345abcd', 'state' => 'stopped']], JSON_THROW_ON_ERROR), 'stderr' => ''];
            }

            return ['status' => 0, 'stdout' => '', 'stderr' => ''];
        };
        $ipProvider = FlyDeployRollout::createFlyInPlaceProvider([
            'app' => 'my-app',
            'run' => $instRun,
            'isServing' => static fn (): bool => true,
            'restore' => static function (): void {},
        ]);
        $gtsProvider = FlyDeployRollout::createFlyInstanceProvider([
            'app' => 'my-app',
            'run' => $instRun,
            'launch' => static fn (): array => $machines[0],
            'isServing' => static fn (): bool => true,
        ]);
        $drainFn = $gtsProvider['drain'];
        $destroyFn = $gtsProvider['destroy'];
        self::assertIsCallable($drainFn);
        self::assertIsCallable($destroyFn);
        $drainFn($machines[0], 5000);
        $destroyFn($machines[0]);

        $mixedErr = '';
        try {
            FlyDeployRollout::assertHomogeneousFlyMachines(
                [$machines[0], array_merge($machines[1], ['imageRef' => 'registry.fly.io/my-app:v2'])],
                ['appName' => 'my-app'],
            );
        } catch (RuntimeException $e) {
            $mixedErr = $e->getMessage();
        }

        self::assertSame($ref['durations'], array_map(FlyDeployRollout::parseFlyDurationMs(...), ['500ms', '5s', '1m30s', '1h2m3s', 'bad', ' 5s ']));
        self::assertSame($ref['grace'], FlyDeployRollout::serviceCheckGraceMs(['config' => ['services' => [['checks' => [['grace_period' => '5s'], ['grace_period' => '1m']]]]]]));
        self::assertSame($ref['machines'], $machines);
        self::assertSame($ref['homo'], $homo);
        self::assertSame($ref['restarted'], $restarted);
        self::assertSame($ref['flyCalls'], $flyCalls);
        self::assertSame($ref['ipName'], $ipProvider['name']);
        self::assertSame($ref['gtsName'], $gtsProvider['name']);
        self::assertSame($ref['instCalls'], $instCalls);
        self::assertSame($ref['mixedErr'], $mixedErr);
    }

    public function test_deploy_rollout_sandbox(): void
    {
        $ref = $this->reference('deploy-rollout-sandbox');
        $fetchCalls = [];
        $stack = HandlerStack::create(new MockHandler([
            new Response(404, [], ''),
            new Response(200, [], 'ok'),
            new Response(200, [], 'ready'),
        ]));
        $stack->push(Middleware::tap(static function (RequestInterface $request) use (&$fetchCalls): void {
            $fetchCalls[] = (string) $request->getUri();
        }));
        $http = new Client(['handler' => $stack]);

        $probeFallback = SandboxDeployRollout::probeSandboxReadiness(['id' => 'sb-1', 'upstreamUrl' => 'http://sb-1.test/', 'sandbox' => null], 1000, $http);
        $probeDirect = SandboxDeployRollout::probeSandboxReadiness(['id' => 'sb-2', 'upstreamUrl' => 'http://sb-2.test', 'sandbox' => null], 1000, $http);

        $execCalls = [];
        $destroyed = [];
        $instProvider = SandboxDeployRollout::createSandboxInstanceProvider([
            'provider' => [
                'name' => 'docker',
                'destroy' => static function (string $id) use (&$destroyed): void {
                    $destroyed[] = $id;
                },
            ],
            'launch' => static function (int $i) use (&$execCalls): array {
                return [
                    'sandbox' => [
                        'id' => "sb-{$i}",
                        'exec' => static function (string $cmd, array $opts = []) use (&$execCalls): array {
                            $execCalls[] = ['cmd' => $cmd, 'timeout' => $opts['timeout'] ?? null];

                            return ['exitCode' => 0, 'stdout' => '', 'stderr' => ''];
                        },
                    ],
                    'upstreamUrl' => "http://sb-{$i}.test",
                ];
            },
            'readinessProbe' => static fn (): bool => true,
        ], $http);

        $createFn = $instProvider['create'];
        $waitReadyFn = $instProvider['waitReady'];
        $drainFn = $instProvider['drain'];
        $destroyFn = $instProvider['destroy'];
        self::assertIsCallable($createFn);
        self::assertIsCallable($waitReadyFn);
        self::assertIsCallable($drainFn);
        self::assertIsCallable($destroyFn);

        $created = $createFn(0);
        $ready = $waitReadyFn($created, 1000);
        $drainFn($created, 5000);
        $destroyFn($created);

        self::assertSame($ref['sigtermCmd'], SandboxDeployRollout::sigtermNodeProcessesCommand(5000));
        self::assertSame($ref['probeFallback'], $probeFallback);
        self::assertSame($ref['probeDirect'], $probeDirect);
        self::assertSame($ref['fetchCalls'], $fetchCalls);
        self::assertSame($ref['providerName'], $instProvider['name']);
        self::assertSame($ref['createdId'], $created['id']);
        self::assertSame($ref['createdUrl'], $created['upstreamUrl']);
        self::assertSame($ref['ready'], $ready);
        self::assertSame($ref['execCalls'], $execCalls);
        self::assertSame($ref['destroyed'], $destroyed);
    }

    public function test_deploy_target_s3(): void
    {
        $ref = $this->reference('deploy-target-s3');
        $s3Calls = [];
        $client = new class($s3Calls)
        {
            /** @param list<array<string,mixed>> $calls */
            public function __construct(private array &$calls) {}

            /**
             * @param  array<string,mixed>  $input
             * @return array<string,mixed>
             */
            public function send(string $command, array $input): array
            {
                $delete = is_array($input['Delete'] ?? null) ? $input['Delete'] : null;
                $delObjs = is_array($delete['Objects'] ?? null) ? $delete['Objects'] : null;
                $this->calls[] = [
                    'cmd' => $command.'Command',
                    'bucket' => $input['Bucket'] ?? null,
                    'key' => $input['Key'] ?? null,
                    'prefix' => $input['Prefix'] ?? null,
                    'contentType' => $input['ContentType'] ?? null,
                    'cacheControl' => $input['CacheControl'] ?? null,
                    'ifNoneMatch' => $input['IfNoneMatch'] ?? null,
                    'deleteKeys' => $delObjs !== null ? array_map(static fn (array $o): string => (string) $o['Key'], $delObjs) : null,
                ];
                if ($command === 'HeadObject') {
                    throw new RuntimeException('NotFound', 404);
                }
                if ($command === 'ListObjectsV2') {
                    return [
                        'Contents' => [
                            ['Key' => 'sites/app1/rel_old/files/index.html'],
                            ['Key' => 'sites/app1/rel_keep/files/index.html'],
                        ],
                        'IsTruncated' => false,
                    ];
                }

                return [];
            }
        };

        $target = S3DeployTarget::create([
            'bucket' => 'static-bucket',
            'publicBaseUrl' => 'https://cdn.example.com/',
            'client' => $client,
        ]);

        $phases = [];
        $logs = [];
        $release = $target->deploy([
            'siteId' => 'app1',
            'releaseId' => 'rel_1',
            'files' => [
                ['path' => '/index.html', 'body' => '<h1>Hi</h1>'],
                ['path' => '/assets/app.js', 'body' => 'console.log(1)'],
            ],
            'routing' => ['basePath' => '/docs/', 'unmatchedPaths' => 'spa'],
            'onPhase' => static function (string $p) use (&$phases): void {
                $phases[] = $p;
            },
            'log' => static function (string $l) use (&$logs): void {
                $logs[] = $l;
            },
        ]);
        $target->remove('app1', ['keepReleaseIds' => ['rel_keep']]);

        $missingIndexErr = null;
        try {
            $target->deploy([
                'siteId' => 'app1',
                'releaseId' => 'rel_2',
                'files' => [['path' => '/app.js', 'body' => 'x']],
                'routing' => ['basePath' => null, 'unmatchedPaths' => '404'],
            ]);
        } catch (S3DeployTargetError $e) {
            $missingIndexErr = ['code' => $e->errorCode, 'message' => $e->getMessage()];
        }

        self::assertSame($ref['contentTypes'], array_map(static fn (string $p): string => S3DeployTarget::contentTypeFor($p), ['/index.html', '/a/b.js', '/a/style.CSS', '/a/noext', '/a/icon.svg']));
        self::assertSame($ref['customCt'], S3DeployTarget::contentTypeFor('/x.bin', ' application/custom '));
        self::assertSame($ref['invalidPaths'], array_map(S3DeployTarget::invalidSitePath(...), ['no-slash', '/dir/', '/a\\b', '/a//b', '/a/../b', '/ok.html']));
        self::assertSame($ref['release'], $release);
        self::assertSame($ref['phases'], $phases);
        self::assertSame($ref['logs'], $logs);
        self::assertSame($ref['missingIndexErr'], $missingIndexErr);
        self::assertSame($ref['s3Calls'], $s3Calls);
    }
}
