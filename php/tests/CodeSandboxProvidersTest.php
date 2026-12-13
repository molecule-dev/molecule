<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Providers\DockerCodeSandbox;
use Molecule\Providers\E2bCodeSandbox;
use Molecule\Providers\FlyApiClient;
use Molecule\Providers\FlyioCodeSandbox;
use Molecule\Providers\FlyioSpritesCodeSandbox;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use RuntimeException;
use Symfony\Component\Process\Process;
use Throwable;

final class CodeSandboxProvidersTest extends TestCase
{
    /**
     * @param  array<string, mixed>  $input
     * @return array<string, mixed>
     */
    private function reference(string $provider, array $input): array
    {
        $node = new Process(['node', __DIR__.'/published/code-sandbox-providers.mjs']);
        $node->setInput(json_encode(['provider' => $provider, 'input' => $input], JSON_THROW_ON_ERROR));

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /**
     * @param  callable(RequestInterface): Response  $responder
     * @param  list<array{method: string, path: string, body: ?array<string, mixed>}>  $recorded
     */
    private static function dynamicClient(callable $responder, array &$recorded, string $stripPrefix = ''): Client
    {
        $queue = array_fill(0, 200, static fn (RequestInterface $req): Response => $responder($req));
        $stack = HandlerStack::create(new MockHandler($queue));
        $stack->push(Middleware::tap(static function (RequestInterface $req) use (&$recorded, $stripPrefix): void {
            $uri = $req->getUri();
            $path = $stripPrefix !== '' && str_starts_with($uri->getPath(), $stripPrefix)
                ? substr($uri->getPath(), strlen($stripPrefix))
                : $uri->getPath();
            $query = $uri->getQuery();
            $fullPath = $query !== '' ? "{$path}?{$query}" : $path;
            $rawBody = (string) $req->getBody();
            $decoded = ($rawBody !== '' && str_contains($req->getHeaderLine('Content-Type'), 'json'))
                ? json_decode($rawBody, true)
                : null;
            $recorded[] = [
                'method' => $req->getMethod(),
                'path' => $fullPath,
                'body' => is_array($decoded) ? $decoded : null,
            ];
        }));

        return new Client(['handler' => $stack, 'http_errors' => false]);
    }

    private static function silentBonds(): Bonds
    {
        $bonds = new Bonds;
        $bonds->bond('logger', new class implements LogWriter
        {
            public function trace(mixed ...$args): void {}

            public function debug(mixed ...$args): void {}

            public function info(mixed ...$args): void {}

            public function warn(mixed ...$args): void {}

            public function error(mixed ...$args): void {}
        });

        return $bonds;
    }

    public function test_code_sandbox_docker(): void
    {
        $projectId = 'proj-docker-1';
        $ref = $this->reference('docker', ['projectId' => $projectId]);

        /** @var list<array{method: string, path: string, body: ?array<string, mixed>}> $recorded */
        $recorded = [];
        $execCounter = 0;
        /** @var array<string, array{stdout: string, stderr: string, exitCode: int}> $execResults */
        $execResults = [];
        $checkpointCalls = 0;
        $commitCalls = 0;
        /** @var array<string, array<string, mixed>> $templates */
        $templates = [];

        $encodeMux = static fn (int $streamType, string $text): string => pack('CxxxN', $streamType, strlen($text)).$text;

        $http = self::dynamicClient(static function (RequestInterface $req) use (
            &$execCounter,
            &$execResults,
            &$checkpointCalls,
            &$commitCalls,
            &$templates,
            $encodeMux,
            $projectId,
        ): Response {
            $method = $req->getMethod();
            $uri = $req->getUri();
            $path = preg_replace('/^\/v1\.44/', '', $uri->getPath()) ?? $uri->getPath();
            $query = $uri->getQuery();
            $apiPath = $query !== '' ? "{$path}?{$query}" : $path;
            $rawBody = (string) $req->getBody();
            $bodyJson = ($rawBody !== '' && str_contains($req->getHeaderLine('Content-Type'), 'json'))
                ? json_decode($rawBody, true)
                : null;

            $jsonResp = static fn (int $status, mixed $data): Response => new Response(
                $status,
                ['Content-Type' => 'application/json'],
                json_encode($data, JSON_THROW_ON_ERROR),
            );

            return match (true) {
                $method === 'POST' && $apiPath === '/networks/create' => $jsonResp(201, ['Id' => 'net-1']),
                $method === 'POST' && $apiPath === '/containers/create' => $jsonResp(201, ['Id' => 'abc123def4567890']),
                $method === 'POST' && str_starts_with($apiPath, '/containers/create?name=mol-capture-') => $jsonResp(201, ['Id' => 'capture-container-1']),
                $method === 'POST' && ($apiPath === '/containers/abc123def4567890/start' || $apiPath === '/containers/capture-container-1/start') => new Response(204),
                $method === 'POST' && str_starts_with($apiPath, '/containers/abc123def4567890/start?checkpoint=') => new Response(204),
                $method === 'POST' && $apiPath === '/containers/abc123def4567890/stop' => new Response(204),
                $method === 'POST' && $apiPath === '/containers/abc123def4567890/checkpoints' => (++$checkpointCalls === 1)
                    ? new Response(201)
                    : $jsonResp(501, ['message' => 'checkpoint not implemented']),
                $method === 'DELETE' && str_starts_with($apiPath, '/containers/abc123def4567890/checkpoints/') => new Response(204),
                $method === 'GET' && $apiPath === '/containers/abc123def4567890/json' => $jsonResp(200, [
                    'Id' => 'abc123def4567890',
                    'Created' => '2026-10-01T10:00:00Z',
                    'Image' => 'sha256:img1',
                    'State' => ['Running' => true, 'StartedAt' => '0001-01-01T00:00:00Z'],
                    'Config' => [
                        'Image' => 'node:22-slim',
                        'Labels' => [
                            'molecule-sandbox.projectId' => $projectId,
                            'molecule-sandbox.managed' => 'true',
                            'molecule-sandbox.volumeName' => 'vol-proj-1',
                        ],
                    ],
                    'Mounts' => [['Type' => 'volume', 'Name' => 'vol-proj-1']],
                    'NetworkSettings' => [
                        'Ports' => [
                            '5173/tcp' => [['HostIp' => '0.0.0.0', 'HostPort' => '49152']],
                            '4000/tcp' => [['HostIp' => '127.0.0.1', 'HostPort' => '49153']],
                        ],
                    ],
                ]),
                $method === 'GET' && $apiPath === '/containers/missing123/json' => $jsonResp(404, ['message' => 'No such container']),
                $method === 'GET' && str_starts_with($apiPath, '/containers/json?all=true') => $jsonResp(200, [[
                    'Id' => 'abc123def4567890',
                    'State' => 'running',
                    'Image' => 'molecule-sandbox-template:tpl-in-use',
                    'ImageID' => 'sha256:tplinuse',
                    'Labels' => ['molecule-sandbox.projectId' => $projectId, 'molecule-sandbox.managed' => 'true'],
                ]]),
                $method === 'POST' && $apiPath === '/containers/abc123def4567890/exec' => (function () use (&$execCounter, &$execResults, $bodyJson, $jsonResp): Response {
                    $execCounter++;
                    $id = "exec-{$execCounter}";
                    $cmd = is_array($bodyJson) && is_array($bodyJson['Cmd'] ?? null) ? (string) ($bodyJson['Cmd'][2] ?? '') : '';
                    if (str_starts_with($cmd, 'ls -la')) {
                        $execResults[$id] = [
                            'stdout' => implode("\n", [
                                'total 12',
                                'drwxr-xr-x 2 node node 4096 1700000000 .',
                                'drwxr-xr-x 2 node node 4096 1700000000 ..',
                                'drwxr-xr-x 2 node node 4096 1700000000 src',
                                '-rw-r--r-- 1 node node 42 1700000000 index.ts',
                                'lrwxrwxrwx 1 node node 7 1700000000 .claude -> .agents',
                            ]),
                            'stderr' => '',
                            'exitCode' => 0,
                        ];
                    } else {
                        $execResults[$id] = ['stdout' => "hello from docker\n", 'stderr' => "warn line\n", 'exitCode' => 0];
                    }

                    return $jsonResp(201, ['Id' => $id]);
                })(),
                $method === 'POST' && str_starts_with($apiPath, '/exec/') && str_ends_with($apiPath, '/start') => (function () use ($apiPath, &$execResults, $encodeMux): Response {
                    $parts = explode('/', $apiPath);
                    $id = $parts[2] ?? '';
                    $data = $execResults[$id] ?? ['stdout' => '', 'stderr' => '', 'exitCode' => 0];

                    return new Response(200, [], $encodeMux(1, $data['stdout']).$encodeMux(2, $data['stderr']));
                })(),
                $method === 'GET' && str_starts_with($apiPath, '/exec/') && str_ends_with($apiPath, '/json') => (function () use ($apiPath, &$execResults, $jsonResp): Response {
                    $parts = explode('/', $apiPath);
                    $id = $parts[2] ?? '';
                    $data = $execResults[$id] ?? ['exitCode' => 0];

                    return $jsonResp(200, ['Running' => false, 'ExitCode' => $data['exitCode']]);
                })(),
                $method === 'POST' && $apiPath === '/containers/abc123def4567890/update' => $jsonResp(200, ['Warnings' => []]),
                $method === 'GET' && str_starts_with($apiPath, '/containers/abc123def4567890/archive') => new Response(200, [], 'FAKE-TAR-BYTES'),
                $method === 'PUT' && str_starts_with($apiPath, '/containers/abc123def4567890/archive') => new Response(200),
                $method === 'GET' && $apiPath === '/volumes' => $jsonResp(200, [
                    'Volumes' => [
                        ['Name' => 'mol-attached', 'CreatedAt' => '2026-10-01T00:00:00Z', 'UsageData' => ['Size' => 1024]],
                        ['Name' => 'mol-orphan', 'CreatedAt' => '2026-10-01T00:00:00Z', 'UsageData' => ['Size' => -1]],
                    ],
                ]),
                $method === 'GET' && str_starts_with($apiPath, '/volumes?filters=') => $jsonResp(200, [
                    'Volumes' => [['Name' => 'mol-orphan']],
                ]),
                $method === 'POST' && str_starts_with($apiPath, '/commit?') => (function () use ($query, &$commitCalls, &$templates, $jsonResp): Response {
                    $commitCalls++;
                    $params = [];
                    parse_str($query, $params);
                    $tag = is_string($params['tag'] ?? null) ? $params['tag'] : '';
                    $templates[$tag] = [
                        'Id' => "sha256:tpl-{$tag}",
                        'Created' => '2026-10-02T12:00:00Z',
                        'Size' => 4096,
                        'Config' => [
                            'Labels' => [
                                'molecule-sandbox.template.id' => $tag,
                                'molecule-sandbox.template.label' => 'v1',
                            ],
                        ],
                    ];

                    return $jsonResp(201, ['Id' => "sha256:tpl-{$tag}"]);
                })(),
                $method === 'GET' && str_starts_with($apiPath, '/images/') && str_ends_with($apiPath, '/json') => (function () use ($apiPath, &$templates, $jsonResp): Response {
                    $ref = rawurldecode(substr($apiPath, strlen('/images/'), -strlen('/json')));
                    $parts = explode(':', $ref, 2);
                    $tag = $parts[1] ?? '';
                    if ($tag === 'tpl-in-use') {
                        return $jsonResp(200, [
                            'Id' => 'sha256:tplinuse',
                            'Created' => '2026-10-01T00:00:00Z',
                            'Size' => 2048,
                            'Config' => ['Labels' => []],
                        ]);
                    }
                    if (! isset($templates[$tag])) {
                        return $jsonResp(404, ['message' => 'no such image']);
                    }

                    return $jsonResp(200, $templates[$tag]);
                })(),
                $method === 'DELETE' && (str_starts_with($apiPath, '/containers/') || str_starts_with($apiPath, '/volumes/')) => new Response(204),
                default => $jsonResp(404, ['message' => "Unhandled {$method} {$apiPath}"]),
            };
        }, $recorded, '/v1.44');

        $provider = new DockerCodeSandbox(
            [
                'host' => '127.0.0.1',
                'port' => 2375,
                'previewUrlTemplate' => 'http://preview.local:{port}',
                'sleep' => static function (int $ms): void {
                    unset($ms);
                },
            ],
            $http,
            self::silentBonds(),
        );

        self::assertSame($ref['name'], $provider->name);
        self::assertSame($ref['hostingCapabilities'], $provider->hostingCapabilities);
        self::assertSame($ref['defaultPorts'], DockerCodeSandbox::resolvePublishPorts());
        self::assertSame($ref['customPorts'], DockerCodeSandbox::resolvePublishPorts([3000, 5173, 3000]));

        $badPortErr = null;
        try {
            DockerCodeSandbox::resolvePublishPorts([70000]);
        } catch (RuntimeException $e) {
            $badPortErr = $e->getMessage();
        }
        self::assertSame($ref['badPortError'], $badPortErr);

        $transientAttempts = 0;
        $retryResult = DockerCodeSandbox::withTransientRetry(
            static function () use (&$transientAttempts): string {
                $transientAttempts++;
                if ($transientAttempts < 2) {
                    throw new RuntimeException('Docker API timeout: POST /containers/create');
                }

                return 'ok-after-retry';
            },
            ['label' => 'test-op', 'delayMs' => static fn (): int => 0],
        );
        self::assertSame($ref['retryResult'], $retryResult);
        self::assertSame($ref['transientAttempts'], $transientAttempts);

        $sbx = $provider->create([
            'projectId' => $projectId,
            'volumeName' => 'vol-proj-1',
            'env' => ['NODE_ENV' => 'development'],
            'labels' => ['custom.tier' => 'pro', 'molecule-sandbox.managed' => 'forged'],
            'publishPorts' => [5173, 4000],
            'restartPolicy' => 'on-failure',
            'resources' => ['cpu' => 2, 'memoryMB' => 512, 'pidsLimit' => 256],
        ]);
        self::assertSame($ref['createdId'], $sbx->id);
        self::assertSame($ref['createdStatus'], $sbx->status);
        $sbx->start();
        self::assertSame($ref['startedStatus'], $sbx->status);
        self::assertSame($ref['preview5173'], $sbx->getPreviewUrl());
        self::assertSame($ref['preview4000'], $sbx->getPreviewUrl(4000));

        $createReq = null;
        foreach ($recorded as $r) {
            if ($r['method'] === 'POST' && $r['path'] === '/containers/create') {
                $createReq = $r;
                break;
            }
        }
        self::assertNotNull($createReq);
        self::assertSame($ref['createLabels'], $createReq['body']['Labels'] ?? null);
        $hc = is_array($createReq['body']['HostConfig'] ?? null) ? $createReq['body']['HostConfig'] : [];
        self::assertSame($ref['createHostConfig'], [
            'NanoCPUs' => $hc['NanoCPUs'] ?? null,
            'Memory' => $hc['Memory'] ?? null,
            'MemorySwap' => $hc['MemorySwap'] ?? null,
            'PidsLimit' => $hc['PidsLimit'] ?? null,
            'NetworkMode' => $hc['NetworkMode'] ?? null,
            'CapDrop' => $hc['CapDrop'] ?? null,
            'CapAdd' => $hc['CapAdd'] ?? null,
            'RestartPolicy' => $hc['RestartPolicy'] ?? null,
            'Binds' => $hc['Binds'] ?? null,
        ]);

        self::assertSame($ref['execRes'], $sbx->exec('echo hi', ['cwd' => '/workspace/app']));
        self::assertSame($ref['dirEntries'], $sbx->readDir('/workspace'));

        self::assertSame($ref['hib1'], $sbx->hibernate());
        self::assertSame($ref['res1'], $sbx->resume());
        self::assertSame($ref['hib2'], $sbx->hibernate());
        self::assertSame($ref['res2'], $sbx->resume());

        $sbx->setResources(['cpu' => 1.5, 'memoryMB' => 1024]);
        $updateReq = null;
        foreach ($recorded as $r) {
            if ($r['method'] === 'POST' && $r['path'] === "/containers/{$sbx->id}/update") {
                $updateReq = $r;
                break;
            }
        }
        self::assertNotNull($updateReq);
        self::assertSame($ref['updateBody'], $updateReq['body']);

        $diskErr = null;
        try {
            $sbx->setResources(['diskMB' => 1024]);
        } catch (RuntimeException $e) {
            $diskErr = $e->getMessage();
        }
        self::assertSame($ref['diskError'], $diskErr);

        self::assertSame($ref['exportedText'], $sbx->exportFiles('/workspace'));
        self::assertSame($ref['desc'], $provider->describe($sbx->id));
        self::assertSame($ref['missingGet'], $provider->get('missing123'));
        self::assertSame($ref['invalidGet'], $provider->get('../etc/passwd'));
        self::assertSame($ref['volumes'], $provider->listVolumes(['namePrefix' => 'mol-']));
        self::assertSame($ref['unattachedVolumes'], $provider->listVolumes(['namePrefix' => 'mol-', 'attached' => false]));

        $tpl = $provider->commitTemplate(['sandboxId' => $sbx->id, 'templateId' => 'snap-1', 'label' => 'v1']);
        self::assertSame($ref['tpl'], $tpl);
        self::assertSame($ref['commitCalls'], $commitCalls);

        $removeInUseErr = null;
        try {
            $provider->removeTemplate('tpl-in-use');
        } catch (RuntimeException $e) {
            $removeInUseErr = $e->getMessage();
        }
        self::assertNotNull($removeInUseErr);
        self::assertNotNull($ref['removeInUseError']);
        self::assertSame($ref['cap'], $provider->capacity());

        $provider->destroy($sbx->id);
    }

    public function test_code_sandbox_e2b(): void
    {
        $projectId = 'proj-e2b-1';
        $ref = $this->reference('e2b', ['projectId' => $projectId]);

        $state = new FakeE2bState;

        $makeSbx = static function (string $sandboxId, string $egressMode) use ($state): object {
            $files = new class
            {
                /**
                 * @param  array<string, mixed>|null  $opts
                 */
                public function read(string $path, ?array $opts = null): string
                {
                    if (($opts['format'] ?? null) === 'bytes') {
                        return "BYTES:{$path}";
                    }

                    return "TEXT:{$path}";
                }

                public function write(string $path, string $data): void
                {
                    unset($path, $data);
                }

                public function remove(string $path): void
                {
                    unset($path);
                }
            };

            $commands = new class($egressMode)
            {
                public function __construct(private readonly string $egressMode) {}

                /**
                 * @param  array<string, mixed>  $opts
                 */
                public function run(string $cmd, array $opts = []): object
                {
                    $res = match (true) {
                        str_contains($cmd, 'curl ') && str_contains($cmd, 'registry.npmjs.org') => [
                            'stdout' => $this->egressMode === 'no-net' ? '000' : '200',
                            'stderr' => '',
                            'exitCode' => 0,
                        ],
                        str_contains($cmd, 'curl ') && (str_contains($cmd, 'example.com') || str_contains($cmd, '1.1.1.1')) => [
                            'stdout' => $this->egressMode === 'open' ? '200' : '000',
                            'stderr' => '',
                            'exitCode' => 0,
                        ],
                        str_starts_with($cmd, 'ls -la') => [
                            'stdout' => implode("\n", [
                                'total 8',
                                'drwxr-xr-x 2 user user 4096 1700000000 .',
                                'drwxr-xr-x 2 user user 4096 1700000000 ..',
                                '-rw-r--r-- 1 user user 128 1700000000 app.ts',
                                'lrwxrwxrwx 1 user user 7 1700000000 .claude -> .agents',
                            ]),
                            'stderr' => '',
                            'exitCode' => 0,
                        ],
                        $cmd === 'exit 7' => (static function (): never {
                            $err = new class('exit status 7') extends RuntimeException
                            {
                                /** @var array{stdout: string, stderr: string, exitCode: int} */
                                public array $result = ['stdout' => '', 'stderr' => 'failed', 'exitCode' => 7];
                            };
                            throw $err;
                        })(),
                        default => ['stdout' => 'ok', 'stderr' => '', 'exitCode' => 0],
                    };
                    if (($opts['background'] ?? false) === true) {
                        return new class($res)
                        {
                            public int $pid = 42;

                            /**
                             * @param  array{stdout: string, stderr: string, exitCode: int}  $res
                             */
                            public function __construct(private readonly array $res) {}

                            /**
                             * @return array{stdout: string, stderr: string, exitCode: int}
                             */
                            public function wait(): array
                            {
                                return $this->res;
                            }
                        };
                    }

                    return (object) $res;
                }
            };

            return new class($sandboxId, $files, $commands, $state)
            {
                public function __construct(
                    public readonly string $sandboxId,
                    public readonly object $files,
                    public readonly object $commands,
                    private readonly FakeE2bState $state,
                ) {}

                public function getHost(int $port): string
                {
                    return "{$port}-{$this->sandboxId}.e2b.app";
                }

                public function setTimeout(int $ms): void
                {
                    unset($ms);
                }

                public function kill(): bool
                {
                    return true;
                }

                public function pause(): bool
                {
                    return true;
                }

                /**
                 * @param  array<string, mixed>  $opts
                 */
                public function updateNetwork(array $opts): void
                {
                    $this->state->networkCalls[] = ['sandboxId' => $this->sandboxId, 'opts' => $opts];
                }
            };
        };

        $fakeClient = new class($state, $makeSbx, $projectId)
        {
            public function __construct(
                private readonly FakeE2bState $state,
                private readonly Closure $makeSbx,
                private readonly string $projectId,
            ) {}

            /**
             * @param  array<string, mixed>  $opts
             */
            public function create(string $templateId, array $opts = []): object
            {
                $this->state->counter++;
                $this->state->createCalls[] = ['templateId' => $templateId, 'opts' => $opts];

                return ($this->makeSbx)('sbx-'.$this->state->counter, $this->state->egressMode);
            }

            /**
             * @param  array<string, mixed>|null  $opts
             */
            public function connect(string $sandboxId, ?array $opts = null): object
            {
                $this->state->connectCalls[] = ['sandboxId' => $sandboxId, 'opts' => $opts];
                if ($sandboxId === 'missing') {
                    throw new RuntimeException('not found', 404);
                }
                if ($sandboxId === 'boom') {
                    throw new RuntimeException('503 upstream', 503);
                }

                return ($this->makeSbx)($sandboxId, $this->state->egressMode);
            }

            /**
             * @param  array<string, mixed>  $opts
             * @return list<array<string, mixed>>
             */
            public function list(array $opts = []): array
            {
                unset($opts);

                return [
                    [
                        'sandboxId' => 'sbx-running',
                        'state' => 'running',
                        'name' => 'snap-in-use',
                        'volumeMounts' => [['name' => 'vol-attached', 'path' => '/workspace/app']],
                    ],
                    ['sandboxId' => 'sbx-paused', 'state' => 'paused', 'name' => 'base'],
                ];
            }

            /**
             * @param  array<string, mixed>  $opts
             */
            public function kill(string $id, array $opts = []): bool
            {
                unset($opts);
                $this->state->killCalls[] = $id;

                return true;
            }

            /**
             * @return array<string, mixed>
             */
            public function getInfo(string $id): array
            {
                if ($id === 'missing') {
                    throw new RuntimeException('not found', 404);
                }
                if ($id === 'sbx-paused') {
                    return [
                        'sandboxId' => $id,
                        'state' => 'paused',
                        'templateId' => 'tpl-golden',
                        'metadata' => ['projectId' => 'proj-paused', 'tier' => 'pro'],
                        'startedAt' => '2026-10-01T08:00:00.000Z',
                        'lifecycle' => ['autoResume' => false],
                        'volumeMounts' => [['name' => 'vol-attached', 'path' => '/workspace/app']],
                    ];
                }

                return [
                    'sandboxId' => $id,
                    'state' => 'running',
                    'templateId' => 'tpl-golden',
                    'metadata' => ['projectId' => $this->projectId],
                    'startedAt' => '2026-10-01T09:00:00.000Z',
                    'lifecycle' => ['autoResume' => false],
                    'volumeMounts' => [['name' => 'vol-attached', 'path' => '/workspace/app']],
                ];
            }

            public function isNotFound(Throwable $error): bool
            {
                return $error->getCode() === 404;
            }

            /**
             * @return array{name: string, volumeId: string}
             */
            public function createVolume(string $name): array
            {
                $v = ['name' => $name, 'volumeId' => "vid-{$name}"];
                $this->state->volumes[$name] = $v;

                return $v;
            }

            /**
             * @return list<array{name: string, volumeId: string}>
             */
            public function listVolumes(): array
            {
                return array_values($this->state->volumes);
            }

            public function destroyVolume(string $vid): bool
            {
                foreach ($this->state->volumes as $k => $v) {
                    if ($v['volumeId'] === $vid) {
                        unset($this->state->volumes[$k]);
                    }
                }

                return true;
            }

            /**
             * @return array{snapshotId: string, names: list<string>}
             */
            public function createSnapshot(string $sandboxId, string $name): array
            {
                unset($sandboxId);
                $s = ['snapshotId' => "team/{$name}:v1", 'names' => ["team/{$name}:v1"]];
                $this->state->snapshots[$name] = $s;

                return $s;
            }

            /**
             * @param  array<string, mixed>|null  $opts
             * @return list<array{snapshotId: string, names: list<string>}>
             */
            public function listSnapshots(?array $opts = null): array
            {
                if (isset($opts['name']) && is_string($opts['name'])) {
                    return isset($this->state->snapshots[$opts['name']]) ? [$this->state->snapshots[$opts['name']]] : [];
                }

                return array_values($this->state->snapshots);
            }

            public function deleteSnapshot(string $snapshotId): bool
            {
                $this->state->snapshotDeletes[] = $snapshotId;

                return true;
            }
        };

        $provider = new E2bCodeSandbox(
            [
                'templateId' => 'molecule-superset',
                'defaultPreviewPort' => 5173,
                'defaultAllowOut' => ['registry.npmjs.org'],
            ],
            $fakeClient,
            null,
            self::silentBonds(),
        );

        self::assertSame($ref['name'], $provider->name);
        self::assertSame($ref['hostingCapabilities'], $provider->hostingCapabilities);
        self::assertSame($ref['nonPublicCidrs'], E2bCodeSandbox::NON_PUBLIC_IPV4_CIDRS);
        self::assertSame($ref['classifyFiltered'], E2bCodeSandbox::classifyEgressProbe(['allowed' => '200', 'deniedHost' => '000', 'deniedIp' => '000']));
        self::assertSame($ref['classifyOpen'], E2bCodeSandbox::classifyEgressProbe(['allowed' => '200', 'deniedHost' => '200', 'deniedIp' => '000']));
        self::assertSame($ref['classifyInconclusive'], E2bCodeSandbox::classifyEgressProbe(['allowed' => '000', 'deniedHost' => '000', 'deniedIp' => '000']));

        $volumeNoMountErr = null;
        try {
            $provider->create(['projectId' => $projectId, 'volumeName' => 'vol-x', 'env' => []]);
        } catch (RuntimeException $e) {
            $volumeNoMountErr = $e->getMessage();
        }
        self::assertSame($ref['volumeNoMountErr'], $volumeNoMountErr);

        $sbx = $provider->create([
            'projectId' => $projectId,
            'env' => ['FOO' => 'bar'],
            'volumeName' => 'vol-attached',
            'volumeMountPath' => '/workspace/app',
        ]);
        self::assertSame($ref['createdId'], $sbx->id);
        self::assertSame($ref['previewUrl'], $sbx->previewUrl);
        self::assertSame($ref['preview4000'], $sbx->getPreviewUrl(4000));
        self::assertSame($ref['createLifecycle'], $state->createCalls[0]['opts']['lifecycle']);
        self::assertSame($ref['createVolumeMounts'], $state->createCalls[0]['opts']['volumeMounts']);

        self::assertSame($ref['nonZeroExec'], $sbx->exec('exit 7'));
        self::assertSame($ref['dirEntries'], $sbx->readDir('/workspace'));
        self::assertSame($ref['hib'], $sbx->hibernate());
        self::assertSame($ref['res'], $sbx->resume());
        $sbx->applyNetwork([], ['open' => true]);

        self::assertSame($ref['descPaused'], $provider->describe('sbx-paused'));
        self::assertSame($ref['descMissing'], $provider->describe('missing'));
        self::assertSame($ref['getMissing'], $provider->get('missing'));

        $getBoomErr = null;
        try {
            $provider->get('boom');
        } catch (RuntimeException $e) {
            $getBoomErr = $e->getMessage();
        }
        self::assertSame($ref['getBoomErr'], $getBoomErr);

        $listed = $provider->list('u1');
        self::assertSame($ref['listedIds'], array_map(static fn ($s): string => $s->id, $listed));
        $listConnectOpts = null;
        foreach ($state->connectCalls as $c) {
            if ($c['sandboxId'] === 'sbx-running') {
                $listConnectOpts = $c['opts'];
                break;
            }
        }
        self::assertSame($ref['listConnectOpts'], $listConnectOpts);

        $ro = $provider->readOnly($sbx->id);
        self::assertNotNull($ro);
        self::assertSame($ref['roBytes'], ($ro['readFileBytes'])('/workspace/a.txt'));

        self::assertSame($ref['vols'], $provider->listVolumes());
        self::assertSame($ref['unattachedVols'], $provider->listVolumes(['attached' => false]));

        $shadowedErr = null;
        try {
            $provider->commitTemplate(['sandboxId' => $sbx->id, 'templateId' => 'snap-new', 'capturePaths' => ['/workspace/app/src']]);
        } catch (RuntimeException $e) {
            $shadowedErr = $e->getMessage();
        }
        self::assertSame($ref['shadowedCaptureErr'], $shadowedErr);

        $committed = $provider->commitTemplate(['sandboxId' => $sbx->id, 'templateId' => 'snap-new', 'capturePaths' => ['/workspace/other'], 'label' => 'fresh']);
        self::assertSame($ref['committed'], [
            'id' => $committed['id'],
            'ref' => $committed['ref'],
            'sizeBytes' => $committed['sizeBytes'],
            'label' => $committed['label'] ?? null,
            'inUse' => $committed['inUse'],
        ]);
        self::assertSame($ref['listedTpls'], $provider->listTemplates(['idPrefix' => 'snap-']));

        $removeInUseErr = null;
        try {
            $provider->removeTemplate('snap-in-use');
        } catch (RuntimeException $e) {
            $removeInUseErr = $e->getMessage();
        }
        self::assertSame($ref['removeInUseErr'], $removeInUseErr);
        $provider->removeTemplate('snap-idle');
        self::assertSame($ref['snapshotDeletes'], $state->snapshotDeletes);

        $state->egressMode = 'filtered';
        self::assertSame($ref['egressFiltered'], $provider->verifyEgress());
        $state->egressMode = 'open';
        self::assertSame($ref['egressOpen'], $provider->verifyEgress());
        $state->egressMode = 'no-net';
        self::assertSame($ref['egressInconclusive'], $provider->verifyEgress());
        self::assertSame($ref['killCalls'], $state->killCalls);
        self::assertSame($ref['networkCalls'], $state->networkCalls);
    }

    public function test_code_sandbox_flyio(): void
    {
        $projectId = 'proj-1';
        $ref = $this->reference('flyio', ['projectId' => $projectId]);

        /** @var list<array{method: string, path: string, body: ?array<string, mixed>}> $requests */
        $requests = [];
        $machineState = 'started';
        /** @var list<array<string, mixed>> $networkPolicies */
        $networkPolicies = [];
        $execOverrideCode = 0;

        $http = self::dynamicClient(static function (RequestInterface $req) use (
            &$machineState,
            &$networkPolicies,
            &$execOverrideCode,
            $projectId,
        ): Response {
            $method = $req->getMethod();
            $uri = $req->getUri();
            $path = preg_replace('/^\/v1/', '', $uri->getPath()) ?? $uri->getPath();
            $query = $uri->getQuery();
            $fullPath = $query !== '' ? "{$path}?{$query}" : $path;
            $rawBody = (string) $req->getBody();
            $body = $rawBody !== '' ? json_decode($rawBody, true) : null;

            $resp = static fn (int $status, mixed $data = null): Response => new Response(
                $status,
                ['Content-Type' => 'application/json'],
                $data === null ? '' : json_encode($data, JSON_THROW_ON_ERROR),
            );

            return match (true) {
                $method === 'GET' && str_starts_with($fullPath, '/apps?org_slug=') => $resp(200, [
                    'total_apps' => 2,
                    'apps' => [['name' => 'mol-sandbox-proj-1'], ['name' => 'other-unrelated-app']],
                ]),
                $method === 'GET' && ($fullPath === '/apps/mol-sandbox-proj-1' || preg_match('/^\/apps\/mol-sandbox-egress-probe-[a-f0-9]+$/', $fullPath) === 1) => $resp(404, ['error' => 'not found']),
                $method === 'POST' && $fullPath === '/apps' => $resp(201, ['name' => is_array($body) ? ($body['name'] ?? '') : '']),
                $method === 'GET' && str_ends_with($fullPath, '/network_policies') => $resp(200, $networkPolicies),
                $method === 'POST' && str_ends_with($fullPath, '/network_policies') => (function () use (&$networkPolicies, $body, $resp): Response {
                    if (is_array($body)) {
                        $networkPolicies = [['id' => 'pol-1', 'name' => $body['name'] ?? '', 'rules' => $body['rules'] ?? []]];
                    }

                    return $resp(200, ['id' => 'pol-1']);
                })(),
                $method === 'POST' && $fullPath === '/apps/tenant-pg/ip_assignments' => $resp(200, [
                    'ip' => 'fdaa:0:1::2',
                    'network' => is_array($body) ? ($body['network'] ?? '') : '',
                ]),
                $method === 'GET' && $fullPath === '/apps/tenant-pg/ip_assignments' => $resp(200, [
                    'ips' => [['ip' => 'fdaa:0:1::2', 'network' => ['name' => 'mol-sandbox-proj-1', 'org_slug' => 'acme']]],
                ]),
                $method === 'DELETE' && str_starts_with($fullPath, '/apps/tenant-pg/ip_assignments/') => $resp(204),
                $method === 'POST' && str_ends_with($fullPath, '/machines') => $resp(200, [
                    'id' => 'mach01',
                    'state' => 'started',
                    'config' => is_array($body) ? ($body['config'] ?? []) : [],
                ]),
                $method === 'GET' && str_contains($fullPath, '/wait?state=started') => $resp(200, ['ok' => true]),
                $method === 'GET' && $fullPath === '/apps/mol-sandbox-proj-1/machines/mach01' => $resp(200, [
                    'id' => 'mach01',
                    'name' => 'attempt-1',
                    'region' => 'iad',
                    'state' => $machineState,
                    'created_at' => '2026-10-01T00:00:00Z',
                    'events' => [['type' => 'start', 'timestamp' => 1700000000000]],
                    'config' => [
                        'image' => 'registry.fly.io/molecule-sandbox:latest',
                        'metadata' => [
                            'molecule-sandbox.managed' => 'true',
                            'molecule-sandbox.projectId' => $projectId,
                            'molecule-sandbox.privateRoutes' => 'tenant-pg=fdaa:0:1::2',
                        ],
                        'services' => [['protocol' => 'tcp', 'internal_port' => 5173, 'ports' => [['port' => 443]], 'autostop' => 'off']],
                    ],
                ]),
                $method === 'GET' && $fullPath === '/apps/mol-sandbox-proj-1/machines/destroyed1' => $resp(200, ['id' => 'destroyed1', 'state' => 'destroyed']),
                $method === 'GET' && $fullPath === '/apps/mol-sandbox-proj-1/machines/missing1' => $resp(404, ['error' => 'not found']),
                $method === 'GET' && $fullPath === '/apps/mol-sandbox-proj-1/machines' => $resp(200, [[
                    'id' => 'mach01',
                    'state' => $machineState,
                    'created_at' => '2026-10-01T00:00:00Z',
                    'events' => [['type' => 'start', 'timestamp' => 1700000000000]],
                    'config' => [
                        'image' => 'registry.fly.io/molecule-sandbox:latest',
                        'metadata' => [
                            'molecule-sandbox.managed' => 'true',
                            'molecule-sandbox.projectId' => $projectId,
                        ],
                    ],
                ]]),
                $method === 'POST' && $fullPath === '/apps/mol-sandbox-proj-1/machines/mach01' => $resp(200, ['id' => 'mach01', 'state' => 'started']),
                $method === 'POST' && $fullPath === '/apps/mol-sandbox-proj-1/machines/mach01/suspend' => (function () use (&$machineState, $resp): Response {
                    $machineState = 'suspended';

                    return $resp(200, []);
                })(),
                $method === 'POST' && $fullPath === '/apps/mol-sandbox-proj-1/machines/mach01/start' => (function () use (&$machineState, $resp): Response {
                    $machineState = 'started';

                    return $resp(200, []);
                })(),
                $method === 'POST' && str_ends_with($fullPath, '/exec') => (function () use ($body, &$execOverrideCode, $resp): Response {
                    $cmd = is_array($body) && is_array($body['command'] ?? null) ? (string) ($body['command'][2] ?? '') : '';
                    if (str_contains($cmd, 'ls -la')) {
                        return $resp(200, [
                            'stdout' => "total 4\ndrwxr-xr-x 2 root root 4096 1700000000 src\n-rw-r--r-- 1 root root 19 1700000000 readme.md\n",
                            'stderr' => '',
                            'exit_code' => 0,
                        ]);
                    }
                    if (str_contains($cmd, "require('net')")) {
                        return $resp(200, ['stdout' => '', 'stderr' => '', 'exit_code' => $execOverrideCode]);
                    }

                    return $resp(200, ['stdout' => "fly-exec-ok\n", 'stderr' => '', 'exit_code' => 0]);
                })(),
                $method === 'DELETE' && (str_contains($fullPath, '/machines/') || str_starts_with($fullPath, '/apps/')) => $resp(200, []),
                default => $resp(404, ['error' => "Unhandled {$method} {$fullPath}"]),
            };
        }, $requests, '/v1');

        $bonds = self::silentBonds();
        $client = new FlyApiClient(
            [
                'token' => 'fly-test-token',
                'baseUrl' => FlyApiClient::normalizeApiUrl('https://api.machines.dev'),
                'sleep' => static function (int $ms): void {
                    unset($ms);
                },
            ],
            $http,
            $bonds,
        );
        $provider = new FlyioCodeSandbox(
            [
                'orgSlug' => 'acme',
                'egressAllowedPorts' => [['protocol' => 'tcp', 'port' => 3128], ['protocol' => 'udp', 'port' => 53]],
                'privateServices' => [['app' => 'tenant-pg', 'port' => 5432]],
            ],
            $client,
            null,
            null,
            $bonds,
        );

        $longProjectId = 'very-long-project-identifier-that-definitely-exceeds-fly-sixty-three-chars';
        self::assertSame($ref['name'], $provider->name);
        self::assertSame($ref['hostingCapabilities'], $provider->hostingCapabilities);
        self::assertSame($ref['defaultIdleAction'], $provider->defaultIdleAction);
        self::assertSame($ref['shortApp'], FlyioCodeSandbox::appNameForProject('mol-sandbox', $projectId));
        self::assertSame($ref['hashedApp'], FlyioCodeSandbox::appNameForProject('mol-sandbox', $longProjectId));
        self::assertSame($ref['namespace'], FlyioCodeSandbox::appNameNamespace('mol-sandbox'));
        self::assertSame($ref['mappedStates'], [
            'started' => FlyioCodeSandbox::mapMachineState('started'),
            'suspended' => FlyioCodeSandbox::mapMachineState('suspended'),
            'starting' => FlyioCodeSandbox::mapMachineState('starting'),
            'failed' => FlyioCodeSandbox::mapMachineState('failed'),
        ]);
        self::assertSame($ref['failedChecks'], [
            'failed' => FlyioCodeSandbox::isFailedState('failed'),
            'launch_failed' => FlyioCodeSandbox::isFailedState('launch_failed'),
            'stopped' => FlyioCodeSandbox::isFailedState('stopped'),
        ]);
        self::assertSame($ref['normalizeUrls'], [
            'empty' => FlyApiClient::normalizeApiUrl(null),
            'bare' => FlyApiClient::normalizeApiUrl('https://api.machines.dev/'),
            'withPath' => FlyApiClient::normalizeApiUrl('http://_api.internal:4280/v1'),
        ]);
        self::assertSame($ref['retryDelays'], [
            'a1' => FlyApiClient::retryDelayMs(1),
            'a2' => FlyApiClient::retryDelayMs(2),
            'a5' => FlyApiClient::retryDelayMs(5),
            'header' => FlyApiClient::retryDelayMs(1, '3'),
            'clamped' => FlyApiClient::retryDelayMs(1, '99'),
        ]);
        self::assertSame(
            $ref['mergedPorts'],
            FlyioCodeSandbox::mergeEgressPorts(
                [['protocol' => 'tcp', 'port' => 3128], ['protocol' => 'udp', 'port' => 53]],
                [['app' => 'tenant-pg', 'port' => 5432]],
            ),
        );
        self::assertSame($ref['parsedServices'], FlyioCodeSandbox::parsePrivateServices('tenant-pg:5432,proxy:3129,tenant-pg:5432'));
        self::assertSame($ref['parsedTargets'], FlyioCodeSandbox::parseEgressProbeTargets('1.1.1.1:443,[2606:4700:4700::1111]:443,bad.host:443'));
        self::assertSame($ref['parsedAllowedPorts'], FlyioCodeSandbox::parseEgressAllowedPorts('tcp:3128,udp:53,8080'));
        self::assertSame($ref['encodedRoutes'], FlyioCodeSandbox::encodePrivateRoutes(['tenant-pg' => 'fdaa:0:1::2']));
        self::assertSame($ref['decodedRoutes'], FlyioCodeSandbox::decodePrivateRoutes('tenant-pg=fdaa:0:1::2'));

        $undeclaredErr = null;
        try {
            FlyioCodeSandbox::assertPrivateRoutesForEnv(
                ['DATABASE_URL' => 'postgres://u:p@secret-db.flycast:5432/db'],
                [['app' => 'tenant-pg', 'port' => 5432]],
            );
        } catch (RuntimeException $e) {
            $undeclaredErr = $e->getMessage();
        }
        self::assertSame($ref['undeclaredFlycastErr'], $undeclaredErr);

        self::assertSame($ref['execRejectionResult'], FlyioCodeSandbox::toExecResult(['stdout' => '', 'stderr' => 'Unhandled rejection: Rejection([PayloadTooLarge])', 'exit_code' => 0]));
        self::assertSame($ref['execSignalResult'], FlyioCodeSandbox::toExecResult(['stdout' => '', 'stderr' => '', 'exit_signal' => 9]));

        $sbx = $provider->create([
            'projectId' => $projectId,
            'env' => ['DATABASE_URL' => 'postgres://u:p@tenant-pg.flycast:5432/db'],
        ]);
        self::assertSame($ref['sandboxId'], $sbx->id);
        self::assertSame($ref['parsedId'], FlyioCodeSandbox::parseSandboxId($sbx->id));
        self::assertSame($ref['previewUrl'], $sbx->previewUrl);
        self::assertSame($ref['execRes'], $sbx->exec('echo hi', ['timeout' => 10_000]));
        self::assertSame($ref['dirEntries'], $sbx->readDir('/workspace'));

        $sbx->sleep();
        self::assertSame($ref['sleepingStatus'], $sbx->status);
        $sbx->wake();
        self::assertSame($ref['awakeStatus'], $sbx->status);

        $provider->activate($sbx->id, ['command' => ['node', 'server.js'], 'idleAction' => 'suspend']);
        self::assertSame($ref['getDestroyed'], $provider->get('mol-sandbox-proj-1:destroyed1'));
        self::assertSame($ref['getMissing'], $provider->get('mol-sandbox-proj-1:missing1'));
        self::assertSame($ref['getMalformed'], $provider->get('bare-id-no-colon'));
        self::assertSame($ref['found'], $provider->find(['projectId' => $projectId]));

        $execOverrideCode = 0;
        $egressFiltered = $provider->verifyEgress();
        self::assertSame('filtered', $egressFiltered['state']);
        self::assertSame($ref['egressFiltered']['state'], $egressFiltered['state']);
        self::assertStringContainsString('tcp/3128, udp/53, tcp/5432', $egressFiltered['detail']);

        $driftVerdict = FlyioCodeSandbox::verdictForProbeExit(0, [
            'app' => 'demo-app',
            'targets' => [['host' => '1.1.1.1', 'port' => 443]],
            'policyPorts' => [['protocol' => 'tcp', 'port' => 3128]],
            'appliedPolicyPorts' => [['protocol' => 'tcp', 'port' => 3128], ['protocol' => 'tcp', 'port' => 443]],
        ]);
        self::assertSame($ref['driftVerdict'], $driftVerdict);
        self::assertSame($ref['archiveMember'], FlyioCodeSandbox::archiveMember('/workspace/app/'));
        self::assertSame(
            $ref['hasLiveLeaseFresh'],
            FlyioCodeSandbox::hasLiveLease([['key' => 'k', 'size' => 1, 'lastModified' => '2026-10-01T00:05:00.000Z']], 600_000, strtotime('2026-10-01T00:10:00Z') * 1000),
        );
        self::assertSame(
            $ref['hasLiveLeaseStale'],
            FlyioCodeSandbox::hasLiveLease([['key' => 'k', 'size' => 1, 'lastModified' => '2026-10-01T00:00:00.000Z']], 600_000, strtotime('2026-10-01T00:20:00Z') * 1000),
        );

        $policyReq = null;
        foreach ($requests as $r) {
            if ($r['method'] === 'POST' && str_ends_with($r['path'], '/network_policies')) {
                $policyReq = $r['body'];
                break;
            }
        }
        self::assertSame($ref['policyApplied'], $policyReq);

        // Verify Guzzle Middleware::tap recording on FlyApiClient retry path (429 -> 200).
        $tappedUrls = [];
        $mock = new MockHandler([
            new Response(429, ['Retry-After' => '1'], 'rate limited'),
            new Response(200, ['Content-Type' => 'application/json'], '{"ok":true}'),
        ]);
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::tap(static function (RequestInterface $req) use (&$tappedUrls): void {
            $tappedUrls[] = (string) $req->getUri();
        }));
        $retryClient = new FlyApiClient(
            ['token' => 't', 'baseUrl' => 'https://api.machines.dev', 'sleep' => static function (int $ms): void {
                unset($ms);
            }],
            new Client(['handler' => $stack, 'http_errors' => false]),
            $bonds,
        );
        self::assertSame(['ok' => true], $retryClient->request('/apps/demo'));
        self::assertCount(2, $tappedUrls);
    }

    public function test_code_sandbox_flyio_sprites(): void
    {
        $projectId = 'My_Project_01!!';
        $ref = $this->reference('flyio-sprites', ['projectId' => $projectId]);

        $state = new FakeSpritesState;

        $makeSprite = static function (string $name, string $status = 'running') use ($state): object {
            return new class($name, $status, $state)
            {
                public string $url;

                public function __construct(
                    public readonly string $name,
                    public string $status,
                    private readonly FakeSpritesState $state,
                ) {
                    $this->url = "https://{$name}.sprites.app";
                }

                /**
                 * @param  list<string>  $args
                 * @param  array<string, mixed>  $options
                 * @return array{stdout: string, stderr: string, exitCode: int}
                 */
                public function execFile(string $file, array $args, array $options = []): array
                {
                    unset($file, $options);
                    $cmd = $args[1] ?? '';
                    if (str_contains($cmd, 'https://example.com')) {
                        return ['stdout' => $this->state->egressCanaryOk ? "OK\n" : "BLOCKED\n", 'stderr' => '', 'exitCode' => 0];
                    }
                    if (str_contains($cmd, 'https://registry.npmjs.org')) {
                        return ['stdout' => $this->state->egressAllowedOk ? "OK\n" : "BLOCKED\n", 'stderr' => '', 'exitCode' => 0];
                    }
                    if ($cmd === 'fail-cmd') {
                        $err = new class('exit 3') extends RuntimeException
                        {
                            /** @var array{stdout: string, stderr: string, exitCode: int} */
                            public array $result = ['stdout' => 'partial', 'stderr' => 'boom', 'exitCode' => 3];
                        };
                        throw $err;
                    }

                    return ['stdout' => "sprite-ok\n", 'stderr' => '', 'exitCode' => 0];
                }

                public function filesystem(string $workingDir = '/'): object
                {
                    unset($workingDir);

                    return new class($this->state)
                    {
                        public function __construct(private readonly FakeSpritesState $state) {}

                        public function readFile(string $path, string $encoding = 'utf8'): string
                        {
                            unset($encoding);
                            if (! array_key_exists($path, $this->state->files)) {
                                throw new RuntimeException("ENOENT: {$path}");
                            }

                            return $this->state->files[$path];
                        }

                        public function writeFile(string $path, string $data): void
                        {
                            $this->state->files[$path] = $data;
                        }

                        /**
                         * @param  array<string, mixed>  $options
                         * @return list<object>
                         */
                        public function readdir(string $path, array $options = []): array
                        {
                            unset($options);
                            if ($path === '/missing') {
                                throw new RuntimeException('ENOENT');
                            }

                            return [
                                new class
                                {
                                    public string $name = 'src';

                                    public function isDirectory(): bool
                                    {
                                        return true;
                                    }
                                },
                                new class
                                {
                                    public string $name = 'index.ts';

                                    public function isDirectory(): bool
                                    {
                                        return false;
                                    }
                                },
                            ];
                        }

                        public function rm(string $path): void
                        {
                            unset($this->state->files[$path]);
                        }
                    };
                }

                /**
                 * @param  array<string, mixed>  $policy
                 */
                public function updateNetworkPolicy(array $policy): void
                {
                    $this->state->policyCalls[] = ['name' => $this->name, 'policy' => $policy];
                }

                /**
                 * @param  array<string, mixed>  $policy
                 */
                public function updateResourcesPolicy(array $policy): void
                {
                    $this->state->resourceCalls[] = ['name' => $this->name, 'policy' => $policy];
                }

                /**
                 * @return array<string, mixed>
                 */
                public function getService(string $svcName): array
                {
                    if (! isset($this->state->services[$svcName])) {
                        throw new RuntimeException('service not found');
                    }

                    return $this->state->services[$svcName];
                }

                /**
                 * @param  array<string, mixed>  $cfg
                 * @return list<array{line: string}>
                 */
                public function createService(string $svcName, array $cfg): array
                {
                    $this->state->services[$svcName] = $cfg;

                    return [['line' => 'started']];
                }

                public function stopService(string $svcName): void
                {
                    unset($svcName);
                }

                public function deleteService(string $svcName): void
                {
                    unset($this->state->services[$svcName]);
                }
            };
        };

        $fakeClient = new class($state, $makeSprite)
        {
            public function __construct(
                private readonly FakeSpritesState $state,
                private readonly Closure $makeSprite,
            ) {}

            public function sprite(string $name): object
            {
                return $this->state->sprites[$name] ?? ($this->makeSprite)($name);
            }

            /**
             * @param  array<string, mixed>  $options
             */
            public function createSprite(string $name, array $options = []): object
            {
                unset($options);
                if (isset($this->state->sprites[$name])) {
                    throw new RuntimeException("Sprite {$name} already exists");
                }
                $sp = ($this->makeSprite)($name, 'running');
                $this->state->sprites[$name] = $sp;

                return $sp;
            }

            public function getSprite(string $name): object
            {
                if (! isset($this->state->sprites[$name])) {
                    throw new RuntimeException('not found', 404);
                }

                return $this->state->sprites[$name];
            }

            /**
             * @param  array<string, mixed>  $options
             * @return array<string, mixed>
             */
            public function listSprites(array $options = []): array
            {
                if (! isset($options['continuationToken'])) {
                    return [
                        'sprites' => [['name' => 'mol-one', 'status' => 'running'], ['name' => 'mol-two', 'status' => 'warm']],
                        'hasMore' => true,
                        'nextContinuationToken' => 'page-2',
                    ];
                }

                return [
                    'sprites' => [['name' => 'mol-three', 'status' => 'cold']],
                    'hasMore' => false,
                ];
            }

            public function deleteSprite(string $name): void
            {
                $this->state->deletedSprites[] = $name;
                if (! isset($this->state->sprites[$name])) {
                    throw new RuntimeException('not found', 404);
                }
                unset($this->state->sprites[$name]);
            }
        };

        $provider = new FlyioSpritesCodeSandbox(
            [
                'namePrefix' => 'mol-',
                'extraViteAllowedHosts' => ['preview.example.dev'],
                'defaultNetworkRules' => [['domain' => 'registry.npmjs.org', 'action' => 'allow']],
                'egressPropagationMs' => 0,
            ],
            $fakeClient,
            null,
            self::silentBonds(),
        );

        self::assertSame($ref['name'], $provider->name);
        self::assertSame($ref['shimPath'], FlyioSpritesCodeSandbox::SPRITES_ACCESS_SHIM_PATH);
        self::assertSame($ref['shimHasStatFallback'], str_contains(FlyioSpritesCodeSandbox::SPRITES_ACCESS_SHIM_SOURCE, 'fs.statSync(path)'));
        self::assertSame($ref['spriteName'], FlyioSpritesCodeSandbox::spriteNameFor('mol-', $projectId));
        self::assertSame($ref['mappedStatuses'], [
            'running' => FlyioSpritesCodeSandbox::mapSpriteStatus('running'),
            'warm' => FlyioSpritesCodeSandbox::mapSpriteStatus('warm'),
            'cold' => FlyioSpritesCodeSandbox::mapSpriteStatus('cold'),
            'booting' => FlyioSpritesCodeSandbox::mapSpriteStatus('booting'),
        ]);
        self::assertSame($ref['renderedEnv'], FlyioSpritesCodeSandbox::renderPlatformEnv(['A' => "it's\nline2", 'B' => 'plain']));

        $templateErr = null;
        try {
            $provider->create(['projectId' => $projectId, 'templateId' => 'tpl-1', 'env' => []]);
        } catch (RuntimeException $e) {
            $templateErr = $e->getMessage();
        }
        self::assertSame($ref['templateErr'], $templateErr);

        $badEnvErr = null;
        try {
            $provider->create(['projectId' => $projectId, 'env' => ['BAD-NAME' => 'x']]);
        } catch (RuntimeException $e) {
            $badEnvErr = $e->getMessage();
        }
        self::assertSame($ref['badEnvErr'], $badEnvErr);

        $sbx = $provider->create([
            'projectId' => $projectId,
            'env' => ['APP_ENV' => 'dev', 'NODE_OPTIONS' => '--max-old-space-size=2048'],
        ]);
        $adopted = $provider->create(['projectId' => $projectId, 'env' => ['APP_ENV' => 'dev']]);

        self::assertSame($ref['createdId'], $sbx->id);
        self::assertSame($ref['adoptedId'], $adopted->id);
        self::assertSame($ref['previewUrl'], $sbx->previewUrl);
        self::assertSame($ref['previewOtherPort'], $sbx->getPreviewUrl(4000));
        self::assertSame($ref['failExec'], $sbx->exec('fail-cmd'));

        $sbx->writeFile('/workspace/hello.txt', 'hello-sprite');
        self::assertSame($ref['readBack'], $sbx->readFile('/workspace/hello.txt'));
        self::assertSame($ref['dirEntries'], $sbx->readDir('/workspace'));

        $sbx->setResources(['memoryMB' => 2048]);
        self::assertSame($ref['resourceCalls'], $state->resourceCalls);

        $cpuErr = null;
        try {
            $sbx->setResources(['cpu' => 2]);
        } catch (RuntimeException $e) {
            $cpuErr = $e->getMessage();
        }
        self::assertSame($ref['cpuErr'], $cpuErr);

        $listed = $provider->list('u1');
        self::assertSame($ref['listed'], array_map(static fn ($s): array => ['id' => $s->id, 'status' => $s->status], $listed));
        self::assertSame($ref['missingGet'], $provider->get('mol-nonexistent'));
        $provider->destroy('mol-nonexistent');

        $rawSprite = $state->sprites[$sbx->id];
        FlyioSpritesCodeSandbox::ensureService($rawSprite, [
            'name' => 'vite',
            'cmd' => 'npx',
            'args' => ['vite', '--port', '5173'],
            'dir' => '/workspace/app',
            'httpPort' => 5173,
        ]);
        FlyioSpritesCodeSandbox::ensureService($rawSprite, [
            'name' => 'vite',
            'cmd' => 'npx',
            'args' => ['vite', '--port', '5174'],
            'dir' => '/workspace/app',
            'httpPort' => 5174,
        ]);
        self::assertSame($ref['finalService'], $state->services['vite']);

        $state->egressCanaryOk = false;
        $state->egressAllowedOk = true;
        self::assertSame($ref['egressFiltered'], $provider->verifyEgress());

        $state->egressCanaryOk = true;
        self::assertSame($ref['egressOpen'], $provider->verifyEgress());

        $state->egressCanaryOk = false;
        $state->egressAllowedOk = false;
        self::assertSame($ref['egressInconclusive'], $provider->verifyEgress());

        self::assertSame($ref['policyCallsCount'], count($state->policyCalls));
        self::assertSame($ref['probeDeleted'], count($state->deletedSprites) >= 3);
    }
}

/** @internal */
final class FakeE2bState
{
    /** @var list<array{templateId: string, opts: array<string, mixed>}> */
    public array $createCalls = [];

    /** @var list<array{sandboxId: string, opts: ?array<string, mixed>}> */
    public array $connectCalls = [];

    /** @var list<string> */
    public array $killCalls = [];

    /** @var list<array{sandboxId: string, opts: array<string, mixed>}> */
    public array $networkCalls = [];

    /** @var list<string> */
    public array $snapshotDeletes = [];

    /** @var array<string, array{name: string, volumeId: string}> */
    public array $volumes = [
        'vol-attached' => ['name' => 'vol-attached', 'volumeId' => 'vid-1'],
        'vol-free' => ['name' => 'vol-free', 'volumeId' => 'vid-2'],
    ];

    /** @var array<string, array{snapshotId: string, names: list<string>}> */
    public array $snapshots = [
        'snap-in-use' => ['snapshotId' => 'team/snap-in-use:latest', 'names' => ['team/snap-in-use:latest']],
        'snap-idle' => ['snapshotId' => 'team/snap-idle:latest', 'names' => ['team/snap-idle:latest']],
    ];

    public int $counter = 0;

    public string $egressMode = 'filtered';
}

/** @internal */
final class FakeSpritesState
{
    /** @var list<array{name: string, policy: array<string, mixed>}> */
    public array $policyCalls = [];

    /** @var list<array{name: string, policy: array<string, mixed>}> */
    public array $resourceCalls = [];

    /** @var array<string, string> */
    public array $files = [];

    /** @var array<string, array<string, mixed>> */
    public array $services = [];

    /** @var list<string> */
    public array $deletedSprites = [];

    /** @var array<string, object> */
    public array $sprites = [];

    public bool $egressCanaryOk = false;

    public bool $egressAllowedOk = true;
}
