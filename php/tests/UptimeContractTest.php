<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use InvalidArgumentException;
use LogicException;
use Molecule\Bonds;
use Molecule\Core\HostedServiceError;
use Molecule\Core\PublicIp;
use Molecule\Core\Uptime;
use Molecule\Providers\FetchUptime;
use Molecule\Providers\HostedUptime;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class UptimeContractTest extends TestCase
{
    /** @var array<string,mixed>|null */
    private static ?array $ref = null;

    /** @return array<string,mixed> */
    private static function ref(): array
    {
        if (self::$ref === null) {
            $process = new Process(['node', __DIR__.'/published/uptime-contract.mjs']);
            /** @var array<string,mixed> $decoded */
            $decoded = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            self::$ref = $decoded;
        }

        return self::$ref;
    }

    public function test_uptime_core(): void
    {
        $ref = self::ref()['core'];

        self::assertSame($ref['limits'], Uptime::LIMITS);

        $bonds = new Bonds;
        $uptime = new Uptime($bonds);
        self::assertSame($ref['initialHas'], $uptime->hasProvider());
        try {
            $uptime->getProvider();
            self::fail('Expected LogicException');
        } catch (LogicException $e) {
            self::assertSame($ref['missingErr'], $e->getMessage());
        }

        $uptime->setProvider(new class
        {
            /** @param array<string,mixed> $spec
             * @return array<string,mixed> */
            public function probe(array $spec): array
            {
                return ['status' => 'operational', 'checkedAt' => '2026-01-01T00:00:00.000Z', 'url' => $spec['url']];
            }
        });
        self::assertSame($ref['hasAfter'], $uptime->hasProvider());
        self::assertSame($ref['delegated'], $uptime->probe(['url' => 'https://example.com']));

        $ipv4 = [];
        foreach (array_keys($ref['ipv4']) as $ip) {
            $ipv4[$ip] = PublicIp::isPublicIpv4((string) $ip);
        }
        self::assertSame($ref['ipv4'], $ipv4);

        $ipv6Bytes = [];
        foreach (array_keys($ref['ipv6Bytes']) as $ip) {
            $ipv6Bytes[$ip] = PublicIp::ipv6ToBytes((string) $ip);
        }
        self::assertSame($ref['ipv6Bytes'], $ipv6Bytes);

        $ipv6 = [];
        foreach (array_keys($ref['ipv6']) as $ip) {
            $ipv6[$ip] = PublicIp::isPublicIpv6((string) $ip);
        }
        self::assertSame($ref['ipv6'], $ipv6);

        self::assertSame($ref['dialable'], [
            'bothPublic' => PublicIp::isDialable([
                ['address' => '1.1.1.1', 'family' => 4],
                ['address' => '2606:2800:220:1:248:1893:25c8:1946', 'family' => 6],
            ]),
            'mixedPrivate' => PublicIp::isDialable([
                ['address' => '1.1.1.1', 'family' => 4],
                ['address' => 'fe80::1', 'family' => 6],
            ]),
        ]);

        $specCases = [
            'null' => null,
            'array' => ['https://example.com'],
            'emptyUrl' => ['url' => ''],
            'longUrl' => ['url' => 'https://example.com/'.str_repeat('a', 2040)],
            'badScheme' => ['url' => 'ftp://example.com/a'],
            'notUrl' => ['url' => 'not-a-url'],
            'badMethod' => ['url' => 'https://example.com', 'method' => 'POST'],
            'timeoutLow' => ['url' => 'https://example.com', 'timeoutMs' => 500],
            'timeoutHigh' => ['url' => 'https://example.com', 'timeoutMs' => 40000],
            'timeoutFloat' => ['url' => 'https://example.com', 'timeoutMs' => 1500.5],
            'statusLow' => ['url' => 'https://example.com', 'expectStatus' => 99],
            'statusHigh' => ['url' => 'https://example.com', 'expectStatus' => 600],
            'emptyText' => ['url' => 'https://example.com', 'expectText' => ''],
            'longText' => ['url' => 'https://example.com', 'expectText' => str_repeat('x', 257)],
            'headWithText' => ['url' => 'https://example.com', 'method' => 'HEAD', 'expectText' => 'ok'],
            'degradedNeg' => ['url' => 'https://example.com', 'degradedLatencyMs' => -1],
            'degradedHigh' => ['url' => 'https://example.com', 'degradedLatencyMs' => 30001],
            'validMinimal' => ['url' => 'https://example.com/health', 'extra' => 'ignored'],
            'validFull' => [
                'url' => 'https://example.com/health',
                'method' => 'GET',
                'timeoutMs' => 5000,
                'expectStatus' => 204,
                'expectText' => 'ok',
                'degradedLatencyMs' => 500,
            ],
        ];
        $validated = [];
        foreach ($specCases as $k => $v) {
            $validated[$k] = Uptime::validateProbeSpec($v);
        }
        self::assertSame($ref['validate'], $validated);

        $normBase = Uptime::validateProbeSpec(['url' => 'https://example.com']);
        $normExpectStatus = Uptime::validateProbeSpec(['url' => 'https://example.com', 'expectStatus' => 201]);
        $normExpectText = Uptime::validateProbeSpec(['url' => 'https://example.com', 'expectText' => 'ok']);
        $normSlow = Uptime::validateProbeSpec(['url' => 'https://example.com', 'degradedLatencyMs' => 100]);
        self::assertTrue($normBase['ok'] && $normExpectStatus['ok'] && $normExpectText['ok'] && $normSlow['ok']);

        self::assertSame($ref['derive'], [
            'failure' => Uptime::deriveProbeStatus(['failure' => 'ECONNREFUSED'], $normBase['spec']),
            'noStatus' => Uptime::deriveProbeStatus([], $normBase['spec']),
            'ok200' => Uptime::deriveProbeStatus(['httpStatus' => 200, 'latencyMs' => 50], $normBase['spec']),
            'redirect302' => Uptime::deriveProbeStatus(['httpStatus' => 302, 'latencyMs' => 50], $normBase['spec']),
            'err503' => Uptime::deriveProbeStatus(['httpStatus' => 503, 'latencyMs' => 50], $normBase['spec']),
            'expectStatusMatch' => Uptime::deriveProbeStatus(['httpStatus' => 201, 'latencyMs' => 50], $normExpectStatus['spec']),
            'expectStatusMiss' => Uptime::deriveProbeStatus(['httpStatus' => 200, 'latencyMs' => 50], $normExpectStatus['spec']),
            'expectTextMissing200' => Uptime::deriveProbeStatus(['httpStatus' => 200, 'expectTextMatched' => false, 'latencyMs' => 50], $normExpectText['spec']),
            'expectTextMissing500' => Uptime::deriveProbeStatus(['httpStatus' => 500, 'expectTextMatched' => false, 'latencyMs' => 50], $normExpectText['spec']),
            'slow200' => Uptime::deriveProbeStatus(['httpStatus' => 200, 'latencyMs' => 250], $normSlow['spec']),
            'slow500' => Uptime::deriveProbeStatus(['httpStatus' => 500, 'latencyMs' => 250], $normSlow['spec']),
        ]);
    }

    public function test_uptime_fetch(): void
    {
        $ref = self::ref()['fetch'];
        $base = 'http://127.0.0.1:45678';

        $sanitize = static function (array $r) use ($base): array {
            unset($r['checkedAt']);
            if (array_key_exists('latencyMs', $r)) {
                $r['latencyMs'] = $r['latencyMs'] >= 0 ? 'nonneg' : 'neg';
            }
            if (isset($r['url'])) {
                $r['url'] = str_replace($base, 'BASE', $r['url']);
            }
            if (isset($r['finalUrl'])) {
                $r['finalUrl'] = str_replace($base, 'BASE', $r['finalUrl']);
            }

            return $r;
        };

        $mock = new MockHandler([
            // okTextMatch
            new Response(200, ['content-type' => 'application/json', 'server' => 'test-srv', 'x-secret' => 'hide'], '{"status":"ok"}'),
            // okTextMiss
            new Response(200, ['content-type' => 'application/json', 'server' => 'test-srv', 'x-secret' => 'hide'], '{"status":"ok"}'),
            // headOk
            new Response(200, ['content-type' => 'application/json', 'server' => 'test-srv', 'x-secret' => 'hide'], ''),
            // redirects2: /r1 -> /r2 -> /ok
            new Response(301, ['location' => '/r2']),
            new Response(302, ['location' => '/ok']),
            new Response(200, ['content-type' => 'application/json', 'server' => 'test-srv', 'x-secret' => 'hide'], '{"status":"ok"}'),
            // redirect303HeadToGet: /see-other -> /ok
            new Response(303, ['location' => '/ok']),
            new Response(200, ['content-type' => 'application/json', 'server' => 'test-srv', 'x-secret' => 'hide'], '{"status":"ok"}'),
            // redirectLoop: 4 hops of 302 (3 followed, 4th returned)
            new Response(302, ['location' => '/loop']),
            new Response(302, ['location' => '/loop']),
            new Response(302, ['location' => '/loop']),
            new Response(302, ['location' => '/loop']),
            // redirectNonHttp
            new Response(302, ['location' => 'ftp://example.com/file']),
            // hugeBodyCap
            new Response(200, ['content-type' => 'text/plain'], str_repeat('A', 1_200_000)),
            // status503
            new Response(503, ['content-type' => 'text/plain'], 'down'),
            // expectStatus404
            new Response(404, [], 'not found'),
        ]);
        $client = new Client(['handler' => HandlerStack::create($mock)]);
        $fetchPrivate = new FetchUptime(['allowPrivateTargets' => true], $client);
        $fetchPublic = new FetchUptime(['resolve' => static fn (): ?array => null], $client);

        try {
            $fetchPrivate->probe(['url' => 'ftp://nope']);
            self::fail('Expected InvalidArgumentException');
        } catch (InvalidArgumentException $e) {
            self::assertSame($ref['invalidSpec']['error'], $e->getMessage());
        }

        $actual = [
            'privateRefused' => $sanitize($fetchPublic->probe(['url' => 'http://127.0.0.1/ok'])),
            'okTextMatch' => $sanitize($fetchPrivate->probe(['url' => "{$base}/ok", 'expectText' => '"ok"'])),
            'okTextMiss' => $sanitize($fetchPrivate->probe(['url' => "{$base}/ok", 'expectText' => 'missing'])),
            'headOk' => $sanitize($fetchPrivate->probe(['url' => "{$base}/ok", 'method' => 'HEAD'])),
            'redirects2' => $sanitize($fetchPrivate->probe(['url' => "{$base}/r1"])),
            'redirect303HeadToGet' => $sanitize($fetchPrivate->probe(['url' => "{$base}/see-other", 'method' => 'HEAD'])),
            'redirectLoop' => $sanitize($fetchPrivate->probe(['url' => "{$base}/loop"])),
            'redirectNonHttp' => $sanitize($fetchPrivate->probe(['url' => "{$base}/bad-scheme"])),
            'hugeBodyCap' => $sanitize($fetchPrivate->probe(['url' => "{$base}/huge"])),
            'status503' => $sanitize($fetchPrivate->probe(['url' => "{$base}/err"])),
            'expectStatus404' => $sanitize($fetchPrivate->probe(['url' => "{$base}/missing", 'expectStatus' => 404])),
        ];

        foreach ($actual as $case => $value) {
            self::assertSame($ref[$case], $value, "Mismatch on FetchUptime case: {$case}");
        }
    }

    public function test_uptime_molecule(): void
    {
        $ref = self::ref()['molecule'];

        self::assertSame($ref['monitorLimits'], HostedUptime::MONITOR_LIMITS);
        self::assertSame($ref['secrets'], HostedUptime::secretDefinitions());

        $history = [];
        $mock = new MockHandler([
            new Response(200, [], json_encode([
                'status' => 'operational',
                'checkedAt' => '2026-01-01T00:00:00.000Z',
                'url' => 'https://example.com',
                'httpStatus' => 200,
                'latencyMs' => 42,
            ], JSON_THROW_ON_ERROR)),
            new Response(200, [], json_encode(['bad' => true], JSON_THROW_ON_ERROR)),
            new Response(200, [], json_encode([
                'monitor' => ['id' => 'mon_1', 'url' => 'https://example.com', 'intervalSeconds' => 300, 'alerting' => false, 'paused' => false],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, [], '{}'),
            new Response(200, [], json_encode(['monitors' => [['id' => 'mon_1']]], JSON_THROW_ON_ERROR)),
            new Response(200, [], json_encode([
                'monitor' => ['id' => 'mon_1'],
                'checks' => [],
                'summary' => ['total' => 0, 'operational' => 0, 'degraded' => 0, 'down' => 0, 'uptimePercent' => null],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, [], json_encode(['removed' => true, 'id' => 'mon_1'], JSON_THROW_ON_ERROR)),
            new Response(401, [], json_encode(['error' => 'bad token', 'errorKey' => 'auth.bad'], JSON_THROW_ON_ERROR)),
            new Response(402, [], json_encode(['error' => 'quota', 'errorKey' => 'billing.quota'], JSON_THROW_ON_ERROR)),
            new Response(404, [], json_encode(['error' => 'missing', 'errorKey' => 'uptime.notFound'], JSON_THROW_ON_ERROR)),
            new Response(413, [], json_encode(['error' => 'too big'], JSON_THROW_ON_ERROR)),
            new Response(429, [], json_encode(['error' => 'rate'], JSON_THROW_ON_ERROR)),
            new Response(503, [], json_encode(['error' => 'paused'], JSON_THROW_ON_ERROR)),
            new Response(502, [], '<html>bad gateway</html>'),
        ]);
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::history($history));
        $client = new Client(['handler' => $stack]);

        $hosted = new HostedUptime(['apiKey' => 'mk_test_123', 'servicesUrl' => 'https://services.test/v1/'], $client);
        $noKey = new HostedUptime(['apiKey' => '', 'servicesUrl' => 'https://services.test/v1'], $client);

        $run = static function (callable $fn): array {
            try {
                return ['result' => $fn()];
            } catch (HostedServiceError $e) {
                return ['error' => $e->getMessage(), 'status' => $e->status, 'errorKey' => $e->errorKey];
            }
        };

        $actual = [
            'noKey' => $run(static fn () => $noKey->probe(['url' => 'https://example.com'])),
            'invalidSpecLocal' => $run(static fn () => $hosted->probe(['url' => 'ftp://bad'])),
            'probeOk' => $run(static fn () => $hosted->probe(['url' => 'https://example.com', 'expectText' => 'hi'])),
            'probeBadVerdict' => $run(static fn () => $hosted->probe(['url' => 'https://example.com'])),
            'schedBadInterval' => $run(static fn () => $hosted->scheduleMonitor(['url' => 'https://example.com', 'intervalSeconds' => 10])),
            'schedOk' => $run(static fn () => $hosted->scheduleMonitor([
                'id' => 'mon_1',
                'url' => 'https://example.com',
                'intervalSeconds' => 300,
                'alertPush' => null,
                'paused' => false,
            ])),
            'schedNoMonitor' => $run(static fn () => $hosted->scheduleMonitor(['url' => 'https://example.com', 'intervalSeconds' => 300])),
            'listOk' => $run(static fn () => $hosted->listMonitors()),
            'histEmptyId' => $run(static fn () => $hosted->monitorHistory('')),
            'histBadLimit' => $run(static fn () => $hosted->monitorHistory('mon_1', 501)),
            'histOk' => $run(static fn () => $hosted->monitorHistory('mon_1', 50)),
            'removeEmptyId' => $run(static fn () => $hosted->removeMonitor('')),
            'removeOk' => $run(static fn () => $hosted->removeMonitor('mon_1')),
            'err401' => $run(static fn () => $hosted->listMonitors()),
            'err402' => $run(static fn () => $hosted->listMonitors()),
            'err404' => $run(static fn () => $hosted->removeMonitor('gone')),
            'err413' => $run(static fn () => $hosted->probe(['url' => 'https://example.com'])),
            'err429' => $run(static fn () => $hosted->listMonitors()),
            'err503' => $run(static fn () => $hosted->listMonitors()),
            'errNonJson' => $run(static fn () => $hosted->listMonitors()),
        ];

        self::assertSame($ref['cases'], $actual);

        $actualRequests = [];
        self::assertIsArray($history);
        foreach ($history as $item) {
            $req = $item['request'];
            $bodyStr = (string) $req->getBody();
            $actualRequests[] = [
                'url' => (string) $req->getUri(),
                'method' => $req->getMethod(),
                'auth' => $req->getHeaderLine('Authorization'),
                'body' => json_encode(json_decode($bodyStr, false, flags: JSON_THROW_ON_ERROR), JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES),
            ];
        }
        self::assertSame($ref['requests'], $actualRequests);
    }
}
