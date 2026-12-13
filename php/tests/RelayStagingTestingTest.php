<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\DockerComposeStaging;
use Molecule\Providers\RelayClient;
use Molecule\Providers\RelayError;
use Molecule\Testing\FixtureRouter;
use Molecule\Testing\MockCache;
use Molecule\Testing\MockDatabase;
use Molecule\Testing\MockEmail;
use Molecule\Testing\MockLogger;
use Molecule\Testing\MockQueue;
use Molecule\Testing\MockServer;
use Molecule\Testing\MockStates;
use Molecule\Testing\SeededRandom;
use Molecule\Testing\TestFixtures;
use Molecule\Testing\TestHelpers;
use Molecule\Testing\ZodWalker;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use RuntimeException;
use Symfony\Component\Process\Process;
use TypeError;

final class RelayStagingTestingTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/relay-staging-testing.mjs', $kind]);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_http_relay(): void
    {
        $ref = $this->reference('http-relay');

        $authChecks = [
            RelayClient::authorizationFor('proj_1:mac_abc'),
            RelayClient::authorizationFor('Basic alreadyEncoded'),
            RelayClient::authorizationFor('rawToken'),
        ];
        $endpointChecks = [
            RelayClient::isRelayEndpoint('https://api.molecule.dev/api/egress-relay/', 'https://api.molecule.dev/api/egress-relay'),
            RelayClient::isRelayEndpoint('https://api.molecule.dev/other', 'https://api.molecule.dev/api/egress-relay'),
        ];
        $statusTexts = array_map(RelayClient::statusTextFor(...), [200, 201, 204, 404, 429, 502, 599]);
        $cleanedHeaders = RelayClient::upstreamHeaders([
            'x-relay-status' => '200',
            'x-relay-error' => '0',
            'access-control-allow-origin' => '*',
            'content-type' => 'application/json',
            'x-custom' => 'keep',
        ]);

        $missingUrlErr = null;
        try {
            (new RelayClient(['relayUrl' => '', 'credential' => 'a:b']))->get('https://ex.test/1');
        } catch (RelayError $e) {
            $missingUrlErr = ['kind' => $e->kind, 'code' => $e->errorCode, 'message' => $e->getMessage()];
        }
        $missingCredErr = null;
        try {
            (new RelayClient(['relayUrl' => 'https://relay.test/r', 'credential' => '']))->get('https://ex.test/1');
        } catch (RelayError $e) {
            $missingCredErr = ['kind' => $e->kind, 'code' => $e->errorCode, 'message' => $e->getMessage()];
        }

        $recorded = [];
        $stack = HandlerStack::create(new MockHandler([
            new Response(200, ['x-relay-status' => '201', 'content-type' => 'application/json', 'x-upstream' => 'yes'], '{"created":true}'),
            new Response(200, ['x-relay-status' => '302', 'location' => 'https://other.test/final'], ''),
            new Response(200, ['x-relay-status' => '200', 'content-type' => 'application/json'], '{"ok":"redirected"}'),
            new Response(403, ['x-relay-error' => '1', 'content-type' => 'application/json'], '{"error":"Host blocked by egress policy"}'),
            new Response(502, [], 'bad gateway'),
            new Response(200, [], 'ok'),
            new Response(200, ['content-type' => 'application/json'], '{"direct":true}'),
            new Response(200, ['x-relay-status' => '301', 'location' => 'https://a.test/2'], ''),
            new Response(200, ['x-relay-status' => '301', 'location' => 'https://a.test/3'], ''),
        ]));
        $stack->push(Middleware::tap(static function (RequestInterface $req) use (&$recorded): void {
            $headers = [];
            foreach ($req->getHeaders() as $k => $vals) {
                $lk = strtolower($k);
                if (in_array($lk, ['authorization', 'content-type'], true)) {
                    $headers[$lk] = implode(', ', $vals);
                }
            }
            $raw = (string) $req->getBody();
            $recorded[] = [
                'url' => (string) $req->getUri(),
                'method' => $req->getMethod(),
                'headers' => $headers,
                'body' => $raw !== '' ? $raw : null,
            ];
        }));
        $http = new Client(['handler' => $stack]);

        $client = new RelayClient([
            'relayUrl' => 'https://relay.test/api/egress-relay',
            'credential' => 'proj_1:secret_mac',
            'maxRedirects' => 1,
            'bypass' => static fn (string $u): bool => parse_url($u, PHP_URL_HOST) === 'bypass.local',
        ], $http);

        $postRes = $client->post('https://upstream.test/items', ['name' => 'A'], [
            'params' => ['q' => 'hello world'],
            'headers' => ['Authorization' => 'Bearer tok', 'X-Trace' => '1'],
        ]);
        $redirRes = $client->post('https://origin1.test/start', ['a' => 1], [
            'headers' => ['Authorization' => 'Bearer secret', 'X-Keep' => 'yes'],
        ]);

        $refusedErr = null;
        try {
            $client->get('https://blocked.test');
        } catch (RelayError $e) {
            $refusedErr = ['kind' => $e->kind, 'code' => $e->errorCode, 'status' => $e->status, 'message' => $e->getMessage()];
        }
        $unavailErr = null;
        try {
            $client->get('https://down.test');
        } catch (RelayError $e) {
            $unavailErr = ['kind' => $e->kind, 'code' => $e->errorCode, 'status' => $e->status, 'message' => $e->getMessage()];
        }
        $protoErr = null;
        try {
            $client->get('https://badproto.test');
        } catch (RelayError $e) {
            $protoErr = ['kind' => $e->kind, 'code' => $e->errorCode, 'status' => $e->status, 'message' => $e->getMessage()];
        }
        $bypassRes = $client->get('https://bypass.local/health');
        $tooManyErr = null;
        try {
            $client->get('https://a.test/1');
        } catch (RelayError $e) {
            $tooManyErr = ['kind' => $e->kind, 'code' => $e->errorCode, 'message' => $e->getMessage()];
        }

        self::assertSame($ref['authChecks'], $authChecks);
        self::assertSame($ref['endpointChecks'], $endpointChecks);
        self::assertSame($ref['statusTexts'], $statusTexts);
        self::assertSame($ref['cleanedHeaders'], $cleanedHeaders);
        self::assertSame($ref['missingUrlErr'], $missingUrlErr);
        self::assertSame($ref['missingCredErr'], $missingCredErr);
        self::assertSame($ref['postRes'], [
            'status' => $postRes['status'],
            'statusText' => $postRes['statusText'],
            'data' => $postRes['data'],
            'headers' => $postRes['headers'],
        ]);
        self::assertSame($ref['redirRes'], ['status' => $redirRes['status'], 'data' => $redirRes['data']]);
        self::assertSame($ref['refusedErr'], $refusedErr);
        self::assertSame($ref['unavailErr'], $unavailErr);
        self::assertSame($ref['protoErr'], $protoErr);
        self::assertSame($ref['bypassRes'], ['status' => $bypassRes['status'], 'data' => $bypassRes['data']]);
        self::assertSame($ref['tooManyErr'], $tooManyErr);

        self::assertCount(count($ref['calls']), $recorded);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['url'], $recorded[$i]['url']);
            self::assertSame($expectedCall['method'], $recorded[$i]['method']);
            if ($expectedCall['body'] !== null) {
                $expPayload = json_decode($expectedCall['body'], true);
                $actPayload = json_decode((string) $recorded[$i]['body'], true);
                self::assertSame($expPayload['method'], $actPayload['method']);
                self::assertSame($expPayload['headers'], $actPayload['headers']);
                self::assertSame($expPayload['bodyBase64'] ?? null, $actPayload['bodyBase64'] ?? null);
            }
        }
    }

    public function test_staging_docker_compose(): void
    {
        $ref = $this->reference('staging-docker-compose');

        $versionChecks = [
            DockerComposeStaging::parseComposeVersion('Docker Compose version v2.24.5'),
            DockerComposeStaging::parseComposeVersion('2.23.9'),
            DockerComposeStaging::parseComposeVersion('nope'),
        ];
        $sufficientChecks = [
            DockerComposeStaging::isComposeVersionSufficient(['major' => 2, 'minor' => 24]),
            DockerComposeStaging::isComposeVersionSufficient(['major' => 2, 'minor' => 23]),
            DockerComposeStaging::isComposeVersionSufficient(['major' => 3, 'minor' => 0]),
        ];
        $portChecks = [
            DockerComposeStaging::fallbackPort(4001, 'feat-login'),
            DockerComposeStaging::fallbackPort(5174, 'feat-login'),
            DockerComposeStaging::fallbackPort(5433, 'fix-billing'),
        ];
        $healthChecks = [
            [DockerComposeStaging::isContainerHealthy(['Service' => 'api', 'State' => 'running', 'Health' => 'healthy']), DockerComposeStaging::containerStatus(['Service' => 'api', 'State' => 'running', 'Health' => 'healthy'])],
            [DockerComposeStaging::isContainerHealthy(['Service' => 'api', 'State' => 'running', 'Health' => 'starting']), DockerComposeStaging::containerStatus(['Service' => 'api', 'State' => 'running', 'Health' => 'starting'])],
            [DockerComposeStaging::isContainerHealthy(['Service' => 'api', 'State' => 'running', 'Health' => '']), DockerComposeStaging::containerStatus(['Service' => 'api', 'State' => 'running', 'Health' => ''])],
            [DockerComposeStaging::isContainerHealthy(null), DockerComposeStaging::containerStatus(null)],
        ];

        $env = ['slug' => 'feat-auth', 'branch' => 'feat/auth', 'type' => 'staging', 'name' => 'staging-feat-auth', 'createdAt' => '2026-12-01T00:00:00Z', 'driver' => 'docker-compose'];
        $composeYaml = DockerComposeStaging::generateComposeFile($env, ['apiPort' => 4010, 'appPort' => 5180, 'dbPort' => 5440]);
        $artifacts = DockerComposeStaging::generateApiDeploymentArtifacts([
            'runtimeDirectory' => 'api',
            'runtimePaths' => ['api/dist', 'app/dist'],
            'runtimeCommand' => ['node', 'dist/server.js'],
            'buildPackages' => ['libvips-dev'],
            'runtimePackages' => ['libvips42'],
            'port' => 8080,
        ]);
        $appDockerfile = DockerComposeStaging::generateAppDockerfile(['VITE_API_URL' => 'http://localhost:4010/api']);
        $nginxConf = DockerComposeStaging::generateNginxConf();

        $driver = new DockerComposeStaging(static fn (): array => ['stdout' => '', 'stderr' => '', 'exitCode' => 0]);
        $errCases = [];
        try {
            DockerComposeStaging::generateApiDeploymentArtifacts(['nodeImage' => 'bad image!']);
        } catch (RuntimeException $e) {
            $errCases['badImage'] = $e->getMessage();
        }
        try {
            DockerComposeStaging::generateApiDeploymentArtifacts(['port' => 70000]);
        } catch (RuntimeException $e) {
            $errCases['badPort'] = $e->getMessage();
        }
        try {
            DockerComposeStaging::generateApiDeploymentArtifacts(['runtimePaths' => ['../escape']]);
        } catch (RuntimeException $e) {
            $errCases['badPath'] = $e->getMessage();
        }
        try {
            DockerComposeStaging::generateApiDeploymentArtifacts(['buildPackages' => ['BAD_PKG']]);
        } catch (RuntimeException $e) {
            $errCases['badPkg'] = $e->getMessage();
        }
        try {
            $driver->logs($env, ['projectPath' => '/tmp'], ['follow' => true]);
        } catch (RuntimeException $e) {
            $errCases['followLogs'] = $e->getMessage();
        }

        $dir = sys_get_temp_dir().'/stage-php-'.bin2hex(random_bytes(6));
        mkdir($dir.'/.molecule/staging', 0755, true);
        try {
            file_put_contents($dir.'/.molecule/staging/docker-compose.staging-feat-auth.yml', $composeYaml);
            file_put_contents($dir.'/.molecule/staging/docker-compose.staging-hand-edited.yml', "services:\n  api: {}\n");
            $listed = $driver->list(['projectPath' => $dir]);
            usort($listed, static fn (array $a, array $b): int => strcmp($a['slug'], $b['slug']));
        } finally {
            @unlink($dir.'/.molecule/staging/docker-compose.staging-feat-auth.yml');
            @unlink($dir.'/.molecule/staging/docker-compose.staging-hand-edited.yml');
            @rmdir($dir.'/.molecule/staging');
            @rmdir($dir.'/.molecule');
            @rmdir($dir);
        }

        self::assertSame($ref['versionChecks'], $versionChecks);
        self::assertSame($ref['sufficientChecks'], $sufficientChecks);
        self::assertSame($ref['portChecks'], $portChecks);
        self::assertSame($ref['healthChecks'], $healthChecks);
        self::assertSame($ref['composeYaml'], $composeYaml);
        self::assertSame($ref['artifacts'], $artifacts);
        self::assertSame($ref['appDockerfile'], $appDockerfile);
        self::assertSame($ref['nginxConf'], $nginxConf);
        self::assertSame($ref['errCases'], $errCases);
        self::assertSame($ref['listed'], $listed);
    }

    public function test_testing(): void
    {
        $ref = $this->reference('testing');

        $user = TestFixtures::createUserFixture(['id' => 'u1', 'username' => 'alice', 'email' => 'alice@ex.com', 'name' => 'Alice', 'createdAt' => '2026-01-01T00:00:00.000Z', 'updatedAt' => '2026-01-01T00:00:00.000Z']);
        $device = TestFixtures::createDeviceFixture(['id' => 'd1', 'userId' => 'u1', 'platform' => 'ios', 'createdAt' => '2026-01-01T00:00:00.000Z', 'updatedAt' => '2026-01-01T00:00:00.000Z']);
        $session = TestFixtures::createSessionFixture(['userId' => 'u1', 'deviceId' => 'd1', 'token' => 'tok', 'expiresAt' => '2026-01-08T00:00:00.000Z']);
        $many = TestFixtures::createMany(static fn (int $i): array => ['idx' => $i], 3);

        $spy = TestHelpers::createSpy(static fn (int $a, int $b): int => $a + $b);
        $spyRes = $spy(2, 3);
        $throwSpy = TestHelpers::createSpy(static function (): never {
            throw new RuntimeException('kaboom');
        });
        try {
            $throwSpy('x');
        } catch (RuntimeException) {
        }

        $caught = TestHelpers::expectThrows(static function (): never {
            throw new TypeError('bad type');
        }, TypeError::class);
        $noThrowErr = '';
        try {
            TestHelpers::expectThrows(static fn (): int => 123);
        } catch (RuntimeException $e) {
            $noThrowErr = $e->getMessage();
        }
        $waitTimeoutErr = '';
        try {
            TestHelpers::waitFor(static fn (): bool => false, ['timeout' => 10, 'interval' => 5]);
        } catch (RuntimeException $e) {
            $waitTimeoutErr = $e->getMessage();
        }

        $cache = new MockCache;
        $cache->set('k1', 'v1', ['tags' => ['t1']]);
        $cache->setMany([['k2', 2], ['k3', 3]], ['tags' => ['t1', 't2']]);
        $cacheGetMany = $cache->getMany(['k1', 'k2', 'missing']);
        $cacheOrSet = $cache->getOrSet('k4', static fn (): string => 'computed');
        $cacheOrSet2 = $cache->getOrSet('k4', static fn (): string => 'ignored');
        $cache->invalidateTag('t1');
        $cacheAfterInv = ['k1' => $cache->has('k1'), 'k2' => $cache->has('k2'), 'k4' => $cache->has('k4')];

        $db = new MockDatabase;
        $db->setQueryResult(['rows' => [['kind' => 'default']], 'rowCount' => 1]);
        $db->setQueryResultOnce(['rows' => [['kind' => 'first']], 'rowCount' => 1]);
        $q1 = $db->query('SELECT 1', [1]);
        $conn = $db->connect();
        $q2 = $conn->query('SELECT 2');
        $dbStats = $db->stats();

        $email = new MockEmail;
        $send1 = $email->sendMail(['to' => ['a@b.com', ['address' => 'c@d.com']], 'subject' => 'Hi']);
        $email->failNext(new RuntimeException('smtp down'));
        $emailErr = '';
        try {
            $email->sendMail(['to' => 'x@y.com', 'subject' => 'Fail']);
        } catch (RuntimeException $e) {
            $emailErr = $e->getMessage();
        }

        $logger = new MockLogger;
        $logger->info('started', ['port' => 3000]);
        $logger->error('failed', 'reason');

        $queue = new MockQueue;
        $q = $queue->queue('jobs');
        $msgId = $q->send(['id' => 'm1', 'body' => ['task' => 'email']]);
        $batchIds = $q->sendBatch([['id' => 'm2', 'body' => 'two']]);
        $sizeBefore = $q->size();
        $received = $q->receive(['maxMessages' => 1]);
        ($received[0]['ack'])();
        $sizeAfterAck = $q->size();
        $queuesList = $queue->listQueues();

        self::assertSame($ref['user'], $user);
        self::assertSame($ref['device'], $device);
        self::assertSame($ref['session'], $session);
        self::assertSame($ref['many'], $many);
        self::assertSame($ref['spyRes'], $spyRes);
        self::assertSame($ref['spyCalls'], $spy->calls);
        self::assertSame($ref['spyCount'], $spy->callCount());
        self::assertSame($ref['throwSpyCount'], $throwSpy->callCount());
        self::assertSame($ref['caughtMsg'], $caught->getMessage());
        self::assertSame($ref['noThrowErr'], $noThrowErr);
        self::assertSame($ref['waitTimeoutErr'], $waitTimeoutErr);
        self::assertSame($ref['cacheGetMany'], $cacheGetMany);
        self::assertSame($ref['cacheOrSet'], $cacheOrSet);
        self::assertSame($ref['cacheOrSet2'], $cacheOrSet2);
        self::assertSame($ref['cacheAfterInv'], $cacheAfterInv);
        self::assertSame($ref['q1'], $q1);
        self::assertSame($ref['q2'], $q2);
        self::assertSame($ref['dbQueries'], $db->queries);
        self::assertSame($ref['dbStats'], $dbStats);
        self::assertSame($ref['send1Accepted'], $send1['accepted']);
        self::assertSame($ref['send1Response'], $send1['response']);
        self::assertSame($ref['emailSentCount'], count($email->sentMessages));
        self::assertSame($ref['emailErr'], $emailErr);
        self::assertSame($ref['loggerLevel'], $logger->getLevel());
        self::assertSame($ref['errorLogsCount'], count($logger->getLogsByLevel('error')));
        self::assertSame($ref['logMessages'], array_map(static fn (array $l): array => [$l['level'], $l['message'], $l['args']], $logger->logs));
        self::assertSame($ref['msgId'], $msgId);
        self::assertSame($ref['batchIds'], $batchIds);
        self::assertSame($ref['sizeBefore'], $sizeBefore);
        self::assertSame($ref['receivedFirst'], ['id' => $received[0]['id'], 'body' => $received[0]['body']]);
        self::assertSame($ref['sizeAfterAck'], $sizeAfterAck);
        self::assertSame($ref['queuesList'], $queuesList);
    }

    public function test_mock_server(): void
    {
        $ref = $this->reference('mock-server');

        $seed = SeededRandom::seedFromPath('personal-finance', '/accounts');
        $rng = SeededRandom::createSeededRandom($seed);
        $rngSeq = [
            $rng(),
            $rng(),
            $rng(),
            SeededRandom::randomDollars($rng, 1, 5000),
            SeededRandom::seededUUID($rng),
            SeededRandom::recentDate($rng),
            SeededRandom::futureDate($rng),
        ];

        $schema = [
            'type' => 'ZodObject',
            'shape' => [
                'email' => ['type' => 'ZodString'],
                'amount' => ['type' => 'ZodNumber'],
                'status' => ['type' => 'ZodEnum', 'enumValues' => ['open', 'closed']],
                'active' => ['type' => 'ZodBoolean'],
                'tags' => ['type' => 'ZodArray', 'elementType' => ['type' => 'ZodString'], 'constraints' => ['min' => 2]],
                'note' => ['type' => 'ZodDefault', 'defaultValue' => 'default-note'],
            ],
        ];
        $generatedRecords = ZodWalker::generateRecords($schema, 2, 'store', '/orders');

        $dir = sys_get_temp_dir().'/mock-php-'.bin2hex(random_bytes(6));
        mkdir($dir, 0755, true);
        try {
            file_put_contents($dir.'/products.json', json_encode([
                ['id' => 'p1', 'name' => 'Mug', 'price' => 1200],
                ['id' => 'p2', 'name' => 'Hat', 'price' => 2500],
            ], JSON_THROW_ON_ERROR));
            file_put_contents($dir.'/cart.json', json_encode([
                ['id' => 'c1', 'quantity' => 2, 'product' => ['id' => 'p1', 'price' => 1200]],
            ], JSON_THROW_ON_ERROR));
            file_put_contents($dir.'/reports.json', json_encode(['summary' => ['total' => 42]], JSON_THROW_ON_ERROR));

            $fixtureSet = MockServer::generateFixtures($dir, 'online-store');
            self::assertNotNull($fixtureSet);
            $serialized = FixtureRouter::serializeFixtureSet($fixtureSet);
            $serializedKeys = array_map(static fn (array $e): string => $e[0], $serialized['endpoints']);
            sort($serializedKeys);

            $routes = FixtureRouter::compileFixtureRoutes($fixtureSet['endpoints']);
            $matchedSingle = FixtureRouter::matchFixtureRoute($routes, 'GET', '/api/products/p%201/');
            $matchedOut = $matchedSingle !== null ? ['key' => $matchedSingle['route']['key'], 'params' => $matchedSingle['params']] : null;

            $server = new MockServer(['appType' => 'online-store', 'fixturesPath' => $dir]);
            $call = static function (string $method, string $path, array $query = []) use ($server): array {
                $r = $server->handleRequest($method, $path, $query);

                return [
                    'status' => $r['status'],
                    'unmatched' => $r['headers']['x-mock-unmatched'] ?? null,
                    'invalidState' => $r['headers']['x-mock-invalid-state'] ?? null,
                    'body' => $r['body'],
                ];
            };

            $rHealth = $call('GET', '/health');
            $rList = $call('GET', '/api/products');
            $rCart = $call('GET', '/api/cart');
            $rReport = $call('GET', '/api/reports/summary');
            $rEmpty = $call('GET', '/api/products', ['_state' => 'empty']);
            $rInvalid = $call('GET', '/api/products', ['_state' => 'bogus']);
            $rUnmatched = $call('GET', '/api/does-not-exist');

            $server->setState('GET /products', ['state' => 'error', 'statusCode' => 503]);
            $rOverride = $call('GET', '/api/products', ['_state' => 'success']);
            $server->clearState('GET /products');
            $server->setDefaultState('unauthorized');
            $rDefaultUnauth = $call('GET', '/api/products');
            $rPerReqWins = $call('GET', '/api/products', ['_state' => 'success']);

            self::assertSame($ref['seed'], $seed);
            self::assertEquals($ref['rngSeq'], $rngSeq);
            self::assertEquals($ref['generatedRecords'], $generatedRecords);
            self::assertSame($ref['serializedKeys'], $serializedKeys);
            self::assertSame($ref['matchedSingle'], $matchedOut);
            self::assertSame($ref['parseStates'], array_map(MockStates::parseState(...), ['success', 'empty', 'error', 'unauthorized', 'other']));
            self::assertSame($ref['unmatchedDelete'], FixtureRouter::unmatchedFixtureResponse('DELETE'));
            self::assertSame($ref['rHealth'], $rHealth);
            self::assertSame($ref['rList'], $rList);
            self::assertSame($ref['rCart'], $rCart);
            self::assertSame($ref['rReport'], $rReport);
            self::assertSame($ref['rEmpty'], $rEmpty);
            self::assertSame($ref['rInvalid'], $rInvalid);
            self::assertSame($ref['rUnmatched'], $rUnmatched);
            self::assertSame($ref['rOverride'], $rOverride);
            self::assertSame($ref['rDefaultUnauth'], $rDefaultUnauth);
            self::assertSame($ref['rPerReqWins'], $rPerReqWins);
        } finally {
            @unlink($dir.'/products.json');
            @unlink($dir.'/cart.json');
            @unlink($dir.'/reports.json');
            @rmdir($dir);
        }
    }
}
