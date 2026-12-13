<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use InvalidArgumentException;
use Molecule\Providers\CloudRunModelHosting;
use Molecule\Providers\DockerModelHosting;
use Molecule\Providers\KoyebModelHosting;
use Molecule\Providers\ModalModelHosting;
use Molecule\Providers\RunPodModelHosting;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use RuntimeException;
use stdClass;
use Symfony\Component\Process\Process;

final class ModelHostingProvidersTest extends TestCase
{
    /**
     * @param  array<string,string|false>  $env
     * @return array<string,mixed>
     */
    private function reference(string $kind, array $env = []): array
    {
        $node = new Process(['node', __DIR__.'/published/model-hosting-providers.mjs', $kind], null, $env);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /**
     * @param  list<Response>  $responses
     * @param  list<array{method:string,url:string,headers:array<string,string>,body:?string}>  $calls
     */
    private static function mockClient(array $responses, array &$calls): Client
    {
        $stack = HandlerStack::create(new MockHandler($responses));
        $stack->push(Middleware::tap(static function (RequestInterface $request) use (&$calls): void {
            $headers = [];
            foreach ($request->getHeaders() as $k => $vals) {
                $lk = strtolower($k);
                if (in_array($lk, ['authorization', 'content-type', 'modal-key', 'modal-secret'], true)) {
                    $headers[$lk] = implode(', ', $vals);
                }
            }
            $raw = (string) $request->getBody();
            $calls[] = [
                'method' => $request->getMethod(),
                'url' => (string) $request->getUri(),
                'headers' => $headers,
                'body' => $raw !== '' ? $raw : null,
            ];
        }));

        return new Client(['handler' => $stack]);
    }

    public function test_model_hosting_cloud_run(): void
    {
        $res = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
        self::assertNotFalse($res);
        $pem = '';
        self::assertTrue(openssl_pkey_export($res, $pem));
        $saJson = json_encode([
            'client_email' => 'svc@my-proj.iam.gserviceaccount.com',
            'private_key' => $pem,
            'private_key_id' => 'kid-1',
        ], JSON_THROW_ON_ERROR);

        $ref = $this->reference('model-hosting-cloud-run', ['TEST_SA_JSON' => $saJson]);

        $key = CloudRunModelHosting::parseServiceAccountKey($saJson);
        $jwt = CloudRunModelHosting::signServiceAccountJwt($key, ['scope' => CloudRunModelHosting::CLOUD_PLATFORM_SCOPE], 'https://oauth.test/token', 1700000000);

        $spec = [
            'name' => 'embed-v1',
            'image' => 'us-docker.pkg.dev/proj/models/embed:1.0',
            'port' => 8080,
            'healthPath' => '/healthz',
            'region' => 'us',
            'accelerator' => ['kind' => 'gpu', 'minVramGb' => 16],
            'scaling' => ['minInstances' => 0, 'maxInstances' => 3, 'idleTimeoutSeconds' => 60, 'concurrency' => 8],
            'access' => 'private',
            'serverEnforcesAuth' => false,
            'env' => ['MODEL_ID' => 'bge-small'],
            'secretEnv' => ['HF_TOKEN' => 'hf_tok'],
            'command' => ['python', '-m', 'server'],
        ];
        $runBody = CloudRunModelHosting::toRunService($spec, 'runner@proj.iam.gserviceaccount.com');
        $fullName = 'projects/my-proj/locations/us-central1/services/embed-v1';
        $readySvc = [
            'name' => $fullName,
            'uri' => 'https://embed-v1-abc.a.run.app',
            'createTime' => '2026-12-01T00:00:00Z',
            'reconciling' => false,
            'invokerIamDisabled' => false,
            'labels' => ['managed-by' => 'molecule-model-hosting'],
            'terminalCondition' => ['state' => 'CONDITION_SUCCEEDED'],
            'template' => [
                'containers' => [['resources' => ['limits' => ['cpu' => '4', 'memory' => '16384Mi', 'nvidia.com/gpu' => '1']]]],
                'scaling' => ['minInstanceCount' => 0, 'maxInstanceCount' => 3],
                'nodeSelector' => ['accelerator' => 'nvidia-l4'],
                'maxInstanceRequestConcurrency' => 8,
            ],
        ];
        $reconcilingSvc = array_merge($readySvc, ['reconciling' => true, 'terminalCondition' => ['state' => 'CONDITION_RECONCILING']]);
        $scaledSvc = $readySvc;
        $scaledSvc['template']['scaling'] = ['minInstanceCount' => 1, 'maxInstanceCount' => 5];

        $calls = [];
        $http = self::mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '{"access_token":"adm_tok_1","expires_in":3600}'),
            new Response(404, ['Content-Type' => 'application/json'], '{}'),
            new Response(200, ['Content-Type' => 'application/json'], '{"name":"operations/op-1"}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode($reconcilingSvc, JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode($readySvc, JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['services' => [$readySvc, ['name' => 'projects/my-proj/locations/us-central1/services/unmanaged', 'labels' => []]]], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{"services":[]}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode($readySvc, JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode($scaledSvc, JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode($readySvc, JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{"id_token":"id_tok_1","expires_in":3600}'),
            new Response(200, ['Content-Type' => 'application/json'], '{}'),
        ], $calls);

        $p = new CloudRunModelHosting([
            'projectId' => 'my-proj',
            'serviceAccountJson' => $saJson,
            'runtimeServiceAccount' => 'runner@proj.iam.gserviceaccount.com',
            'apiBaseUrl' => 'https://run.test',
            'tokenUrl' => 'https://oauth.test/token',
            'pollIntervalMs' => 0,
        ], $http);

        $logs = [];
        $deployed = $p->deploy($spec, ['log' => static function (string $m) use (&$logs): void {
            $logs[] = $m;
        }, 'timeoutMs' => 5000]);
        $listed = $p->list();
        $scaled = $p->scale($fullName, ['minInstances' => 1, 'maxInstances' => 5, 'idleTimeoutSeconds' => 0]);
        $headers = $p->authHeaders($fullName);
        $p->remove($fullName);

        $badRegionErr = '';
        try {
            $p->deploy(array_merge($spec, ['region' => 'us-west1']));
        } catch (RuntimeException $e) {
            $badRegionErr = $e->getMessage();
        }

        self::assertSame($ref['capabilities'], $p->capabilities);
        self::assertSame($ref['jwt'], $jwt);
        self::assertSame($ref['runBody'], $runBody);
        self::assertSame($ref['fromFailed'], CloudRunModelHosting::fromRunService([
            'name' => $fullName,
            'terminalCondition' => ['state' => 'CONDITION_FAILED', 'message' => 'internal detail'],
        ]));
        self::assertSame($ref['deployed'], $deployed);
        self::assertSame($ref['logs'], $logs);
        self::assertSame($ref['listed'], $listed);
        self::assertSame($ref['scaled'], $scaled);
        self::assertSame($ref['headers'], $headers);
        self::assertSame($ref['badRegionErr'], $badRegionErr);
        self::assertSame(
            $ref['calls'],
            array_map(static fn (array $c): array => ['method' => $c['method'], 'url' => $c['url'], 'hasBody' => $c['body'] !== null], $calls),
        );
    }

    public function test_model_hosting_docker(): void
    {
        $ref = $this->reference('model-hosting-docker');
        $spec = [
            'name' => 'whisper-local',
            'image' => 'ghcr.io/org/whisper:v2',
            'port' => 8000,
            'healthPath' => '/health',
            'region' => 'local',
            'accelerator' => ['kind' => 'gpu', 'minVramGb' => 8],
            'scaling' => ['minInstances' => 1, 'maxInstances' => 1, 'idleTimeoutSeconds' => 0],
            'access' => 'private',
            'serverEnforcesAuth' => true,
            'cpu' => 2,
            'memoryMb' => 4096,
            'env' => ['DEVICE' => 'cuda'],
            'secretEnv' => ['API_KEY' => 'secret'],
            'command' => ['uvicorn', 'app:app'],
        ];

        $inspectedRunning = [
            'Id' => 'cid_1',
            'Name' => '/molecule-model-whisper-local',
            'Created' => '2026-12-01T00:00:00Z',
            'State' => ['Status' => 'running', 'Running' => true],
            'Config' => [
                'Labels' => [
                    'managed-by' => 'molecule-model-hosting',
                    'molecule.model-hosting.name' => 'whisper-local',
                    'molecule.model-hosting.health-path' => '/health',
                    'molecule.model-hosting.port' => '8000',
                ],
            ],
            'HostConfig' => ['DeviceRequests' => [['Count' => 1]]],
            'NetworkSettings' => ['Ports' => ['8000/tcp' => [['HostIp' => '127.0.0.1', 'HostPort' => '49152']]]],
        ];
        $inspectedStopped = array_merge($inspectedRunning, ['State' => ['Status' => 'exited', 'Running' => false, 'Error' => '']]);

        $routes = [
            ['status' => 200, 'body' => "{\"status\":\"Pulling\"}\n{\"status\":\"Done\"}\n"],
            ['status' => 404, 'body' => ''],
            ['status' => 201, 'body' => '{"Id":"cid_1","Warnings":[]}'],
            ['status' => 204, 'body' => ''],
            ['status' => 200, 'body' => json_encode($inspectedRunning, JSON_THROW_ON_ERROR)],
            ['status' => 200, 'body' => json_encode([['Names' => ['/molecule-model-whisper-local']]], JSON_THROW_ON_ERROR)],
            ['status' => 200, 'body' => json_encode($inspectedRunning, JSON_THROW_ON_ERROR)],
            ['status' => 204, 'body' => ''],
            ['status' => 200, 'body' => json_encode($inspectedStopped, JSON_THROW_ON_ERROR)],
            ['status' => 204, 'body' => ''],
        ];
        $dockerCalls = [];
        $transport = static function (string $method, string $path, mixed $body = null) use (&$routes, &$dockerCalls): array {
            $dockerCalls[] = ['method' => $method, 'path' => $path, 'body' => $body !== null ? json_decode(json_encode($body, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR) : null];
            $next = array_shift($routes);
            if ($next === null) {
                throw new RuntimeException("Unexpected docker call: {$method} {$path}");
            }

            return $next;
        };

        $httpCalls = [];
        $http = self::mockClient([new Response(200, [], 'ok')], $httpCalls);
        $p = new DockerModelHosting(['publicHost' => 'gpu.local', 'pollIntervalMs' => 0, 'transport' => $transport], $http);

        $logs = [];
        $deployed = $p->deploy($spec, ['log' => static function (string $m) use (&$logs): void {
            $logs[] = $m;
        }, 'timeoutMs' => 5000]);
        $listed = $p->list();
        $scaled = $p->scale('molecule-model-whisper-local', ['minInstances' => 0, 'maxInstances' => 1, 'idleTimeoutSeconds' => 0]);
        $headers = $p->authHeaders('molecule-model-whisper-local');
        $p->remove('molecule-model-whisper-local');

        $scaleZeroErr = '';
        try {
            $p->deploy(array_merge($spec, ['scaling' => ['minInstances' => 0, 'maxInstances' => 1, 'idleTimeoutSeconds' => 0]]));
        } catch (InvalidArgumentException $e) {
            $scaleZeroErr = $e->getMessage();
        }

        self::assertSame($ref['capabilities'], $p->capabilities);
        self::assertSame($ref['splitTag'], DockerModelHosting::splitImage('localhost:5000/org/img:1.2'));
        self::assertSame($ref['splitDefault'], DockerModelHosting::splitImage('localhost:5000/org/img'));
        self::assertSame($ref['splitDigest'], DockerModelHosting::splitImage('ghcr.io/org/img@sha256:abc'));
        self::assertSame($ref['createBody'], json_decode(json_encode(DockerModelHosting::toCreateBody($spec, '127.0.0.1', 1), JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
        self::assertSame($ref['deployed'], $deployed);
        self::assertSame($ref['logs'], $logs);
        self::assertSame($ref['listed'], $listed);
        self::assertSame($ref['scaled'], $scaled);
        self::assertSame($ref['headers'], $headers);
        self::assertSame($ref['scaleZeroErr'], $scaleZeroErr);
        self::assertSame($ref['dockerCalls'], $dockerCalls);
        self::assertSame($ref['fetchUrls'], array_map(static fn (array $c): string => $c['url'], $httpCalls));
    }

    public function test_model_hosting_koyeb(): void
    {
        $ref = $this->reference('model-hosting-koyeb');
        $spec = [
            'name' => 'rerank-api',
            'image' => 'ghcr.io/org/rerank:1.0',
            'port' => 8000,
            'healthPath' => '/ready',
            'region' => 'eu',
            'accelerator' => ['kind' => 'gpu', 'minVramGb' => 40],
            'scaling' => ['minInstances' => 0, 'maxInstances' => 2, 'idleTimeoutSeconds' => 600, 'concurrency' => 4],
            'access' => 'private',
            'serverEnforcesAuth' => true,
            'env' => ['MODE' => 'prod'],
            'secretEnv' => ['TOKEN' => 'tok'],
            'command' => ['serve', '--port', '8000'],
        ];
        $def = KoyebModelHosting::toDefinition($spec, 'fra', 'large');
        $app = ['id' => 'app_1', 'name' => 'rerank-api', 'domains' => [['name' => 'rerank-api-org.koyeb.app']]];
        $svcHealthy = [
            'id' => 'svc_1',
            'name' => 'rerank-api',
            'app_id' => 'app_1',
            'created_at' => '2026-12-01T00:00:00Z',
            'status' => 'HEALTHY',
            'latest_deployment_id' => 'dep_1',
        ];
        $defScaled = array_merge($def, ['scalings' => [['min' => 1, 'max' => 4]]]);

        $calls = [];
        $http = self::mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '{"apps":[]}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['app' => $app], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{"services":[]}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['service' => array_merge($svcHealthy, ['status' => 'STARTING'])], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['service' => $svcHealthy], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['app' => $app], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['services' => [$svcHealthy], 'has_next' => false], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['app' => $app], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['deployment' => ['definition' => $def]], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['service' => $svcHealthy], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['deployment' => ['definition' => $def]], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['service' => $svcHealthy], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['app' => $app], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['deployment' => ['definition' => $defScaled]], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(['service' => $svcHealthy], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{}'),
        ], $calls);

        $p = new KoyebModelHosting(['apiToken' => 'koy_tok', 'apiBaseUrl' => 'https://koyeb.test', 'pollIntervalMs' => 0], $http);
        $logs = [];
        $deployed = $p->deploy($spec, ['log' => static function (string $m) use (&$logs): void {
            $logs[] = $m;
        }, 'timeoutMs' => 5000]);
        $listed = $p->list();
        $scaled = $p->scale('svc_1', ['minInstances' => 1, 'maxInstances' => 4, 'idleTimeoutSeconds' => 300]);
        $headers = $p->authHeaders('svc_1');
        $p->remove('svc_1');

        self::assertSame($ref['capabilities'], $p->capabilities);
        self::assertSame($ref['instanceGpu'], KoyebModelHosting::instanceTypeFor($spec, 'large'));
        self::assertSame($ref['statuses'], array_map(KoyebModelHosting::statusOf(...), ['HEALTHY', 'PAUSED', 'UNHEALTHY', 'DELETING', 'STARTING']));
        self::assertSame($ref['def'], $def);
        self::assertSame($ref['deployed'], $deployed);
        self::assertSame($ref['logs'], $logs);
        self::assertSame($ref['listed'], $listed);
        self::assertSame($ref['scaled'], $scaled);
        self::assertSame($ref['headers'], $headers);
        self::assertSame(
            $ref['calls'],
            array_map(static fn (array $c): array => ['method' => $c['method'], 'url' => $c['url'], 'body' => $c['body'] !== null ? json_decode($c['body'], true) : null], $calls),
        );
    }

    public function test_model_hosting_modal(): void
    {
        $ref = $this->reference('model-hosting-modal');
        $spec = [
            'name' => 'vllm-edge',
            'image' => 'vllm/vllm-openai:latest',
            'port' => 8000,
            'healthPath' => '/health',
            'region' => 'us',
            'accelerator' => ['kind' => 'gpu', 'minVramGb' => 20],
            'scaling' => ['minInstances' => 0, 'maxInstances' => 4, 'idleTimeoutSeconds' => 120, 'concurrency' => 16],
            'access' => 'private',
            'cpu' => 4,
            'memoryMb' => 16384,
            'env' => ['VLLM_LOGGING_LEVEL' => 'INFO'],
            'secretEnv' => ['HF_TOKEN' => 'hf_123'],
            'command' => ['python3', '-m', 'vllm.entrypoints.openai.api_server', '--port', '8000'],
        ];

        $pySrc = ModalModelHosting::appSource($spec, ['addPython' => '3.12', 'startupTimeoutSeconds' => 600]);
        $runCalls = [];
        $runRoutes = [
            ['code' => 0, 'stdout' => 'deployed', 'stderr' => ''],
            ['code' => 0, 'stdout' => json_encode([
                ['app_id' => 'ap-1', 'description' => 'vllm-edge', 'state' => 'deployed', 'created_at' => '2026-12-01T00:00:00Z'],
                ['app_id' => 'ap-2', 'description' => 'old', 'state' => 'stopped'],
            ], JSON_THROW_ON_ERROR), 'stderr' => ''],
            ['code' => 0, 'stdout' => json_encode([
                ['app_id' => 'ap-1', 'description' => 'vllm-edge', 'state' => 'deployed', 'created_at' => '2026-12-01T00:00:00Z'],
            ], JSON_THROW_ON_ERROR), 'stderr' => ''],
            ['code' => 0, 'stdout' => '', 'stderr' => ''],
            ['code' => 0, 'stdout' => '', 'stderr' => ''],
        ];
        $runner = static function (string $bin, array $args, array $opts) use (&$runRoutes, &$runCalls): array {
            $runCalls[] = ['bin' => $bin, 'args' => $args, 'env' => $opts['env']];
            $next = array_shift($runRoutes);
            if ($next === null) {
                throw new RuntimeException("Unexpected modal runner call: {$bin}");
            }

            return $next;
        };

        $httpCalls = [];
        $http = self::mockClient([new Response(200, [], 'ok')], $httpCalls);
        $p = new ModalModelHosting([
            'tokenId' => 'ak-1',
            'tokenSecret' => 'as-1',
            'workspace' => 'acme',
            'environment' => 'prod',
            'environmentSuffix' => 'prod',
            'proxyTokenId' => 'wk-1',
            'proxyTokenSecret' => 'ws-1',
            'addPython' => '3.12',
            'pollIntervalMs' => 1,
            'runner' => $runner,
        ], $http);

        $logs = [];
        $deployed = $p->deploy($spec, ['log' => static function (string $m) use (&$logs): void {
            $logs[] = $m;
        }, 'timeoutMs' => 5000]);
        $listed = $p->list();
        $scaled = $p->scale('vllm-edge', ['minInstances' => 1, 'maxInstances' => 6, 'idleTimeoutSeconds' => 300]);
        $headers = $p->authHeaders('vllm-edge');
        $est = $p->estimate($spec, ['requestsPerDay' => 1000, 'busyMsPerRequest' => 500]);
        $p->remove('vllm-edge');

        $concErr = '';
        try {
            $p->scale('vllm-edge', ['minInstances' => 1, 'maxInstances' => 2, 'idleTimeoutSeconds' => 60, 'concurrency' => 4]);
        } catch (RuntimeException $e) {
            $concErr = $e->getMessage();
        }

        self::assertSame($ref['capabilities'], $p->capabilities);
        self::assertSame($ref['pyLiterals'], [
            ModalModelHosting::toPython(null),
            ModalModelHosting::toPython(true),
            ModalModelHosting::toPython(false),
            ModalModelHosting::toPython(42),
            ModalModelHosting::toPython('hi'),
            ModalModelHosting::toPython([1, 'a']),
            ModalModelHosting::toPython(new stdClass),
        ]);
        self::assertSame($ref['gpu'], ModalModelHosting::gpuFor($spec));
        self::assertSame($ref['url'], ModalModelHosting::endpointUrl(['workspace' => 'acme', 'environmentSuffix' => 'prod'], 'vllm-edge'));
        self::assertSame($ref['fromStopped'], ModalModelHosting::fromAppRow(['description' => 'x', 'state' => 'stopped'], ['workspace' => 'acme']));
        self::assertSame($ref['pySrc'], $pySrc);
        self::assertSame($ref['deployed'], $deployed);
        self::assertSame($ref['logs'], $logs);
        self::assertSame($ref['listed'], $listed);
        self::assertSame($ref['scaled'], $scaled);
        self::assertSame($ref['headers'], $headers);
        self::assertEquals($ref['est'], $est);
        self::assertSame($ref['concErr'], $concErr);
        self::assertSame($ref['runCalls'], $runCalls);
        self::assertSame(
            $ref['fetchCalls'],
            array_map(static fn (array $c): array => ['method' => $c['method'], 'url' => $c['url'], 'headers' => $c['headers']], $httpCalls),
        );
    }

    public function test_model_hosting_runpod(): void
    {
        $ref = $this->reference('model-hosting-runpod');
        $spec = [
            'name' => 'flux-gpu',
            'image' => 'ghcr.io/org/flux:1.0',
            'port' => 8000,
            'healthPath' => '/ping',
            'region' => 'us',
            'accelerator' => ['kind' => 'gpu', 'minVramGb' => 24],
            'scaling' => ['minInstances' => 0, 'maxInstances' => 3, 'idleTimeoutSeconds' => 30, 'concurrency' => 2],
            'access' => 'private',
            'env' => ['PRECISION' => 'fp16'],
            'secretEnv' => ['MODEL_KEY' => 'k1'],
            'command' => ['python', 'serve.py'],
        ];
        $epRow = [
            'id' => 'ep_rp_1',
            'name' => 'flux-gpu',
            'templateId' => 'tpl_1',
            'workersMin' => 0,
            'workersMax' => 3,
            'idleTimeout' => 30,
            'gpuTypeIds' => ['AMPERE_24'],
            'dataCenterIds' => ['US-TX-3'],
            'createdAt' => '2026-12-01T00:00:00Z',
            'workers' => [],
        ];

        $calls = [];
        $http = self::mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '[]'),
            new Response(200, ['Content-Type' => 'application/json'], '{"id":"tpl_1","name":"flux-gpu-template"}'),
            new Response(200, ['Content-Type' => 'application/json'], '[]'),
            new Response(200, ['Content-Type' => 'application/json'], '{"data":{"saveEndpoint":{"id":"ep_rp_1","name":"flux-gpu"}}}'),
            new Response(200, [], 'ok'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode($epRow, JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([$epRow], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(array_merge($epRow, ['workersMin' => 1, 'workersMax' => 5, 'idleTimeout' => 60, 'workers' => [[]]]), JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode($epRow, JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode(array_merge($epRow, ['workersMin' => 0, 'workersMax' => 0]), JSON_THROW_ON_ERROR)),
            new Response(204, [], ''),
            new Response(204, [], ''),
        ], $calls);

        $p = new RunPodModelHosting([
            'apiKey' => 'rp_key_1',
            'restBaseUrl' => 'https://rest.runpod.test/v1',
            'graphqlUrl' => 'https://graphql.runpod.test',
            'endpointUrlTemplate' => 'https://{id}.runpod.test',
            'pollIntervalMs' => 0,
        ], $http);

        $logs = [];
        $deployed = $p->deploy($spec, ['log' => static function (string $m) use (&$logs): void {
            $logs[] = $m;
        }, 'timeoutMs' => 5000]);
        $fetched = $p->get('ep_rp_1');
        $listed = $p->list();
        $scaled = $p->scale('ep_rp_1', ['minInstances' => 1, 'maxInstances' => 5, 'idleTimeoutSeconds' => 60, 'concurrency' => 4]);
        $headers = $p->authHeaders('ep_rp_1');
        $p->remove('ep_rp_1');

        self::assertSame($ref['capabilities'], $p->capabilities);
        self::assertSame($ref['gqlLit'], RunPodModelHosting::toGraphQLLiteral(['name' => 'a', 'count' => 2, 'flags' => [true, null], 'type' => 'LB']));
        self::assertSame($ref['gpuIds'], RunPodModelHosting::gpuIdsFor($spec));
        self::assertSame($ref['template'], RunPodModelHosting::toTemplate($spec, 20));
        self::assertSame($ref['deployed'], $deployed);
        self::assertSame($ref['logs'], $logs);
        self::assertSame($ref['fetched'], $fetched);
        self::assertSame($ref['listed'], $listed);
        self::assertSame($ref['scaled'], $scaled);
        self::assertSame($ref['headers'], $headers);
        self::assertSame(
            $ref['calls'],
            array_map(static fn (array $c): array => ['method' => $c['method'], 'url' => $c['url'], 'body' => $c['body'] !== null ? json_decode($c['body'], true) : null], $calls),
        );
    }
}
