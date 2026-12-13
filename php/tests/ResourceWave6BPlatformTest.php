<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Database\SQLiteConnection;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Core\Database;
use Molecule\Providers\SqliteStore;
use Molecule\Resources\ReadingsResource;
use Molecule\Resources\StatusPageResource;
use Molecule\Resources\StreakResource;
use Molecule\Resources\TagResource;
use Molecule\Resources\TemplateResource;
use Molecule\Resources\TrashResource;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ResourceWave6BPlatformTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(
            ['node', __DIR__.'/../integration/published/resource-wave6b-platform.mjs', $kind],
            null,
            ['LOG_LEVEL' => 'silent'],
        );

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @return array{0:Bonds,1:SQLiteConnection} */
    private function makeEnv(): array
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
        $pool = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
        $db = new Database($bonds);
        $db->setPool($pool);
        $db->setStore(new SqliteStore($pool));

        return [$bonds, $pool];
    }

    /**
     * Strip dynamic UUIDs/timestamps for structural parity comparisons.
     *
     * @param  list<string>  $dynamicKeys
     */
    private static function scrub(
        mixed $value,
        array $dynamicKeys = [
            'id',
            'serviceId',
            'tagId',
            'createdAt',
            'updatedAt',
            'checkedAt',
            'taggedAt',
            'trashedAt',
            'expiresAt',
            'restoredAt',
            'purgedAt',
        ],
    ): mixed {
        if (! is_array($value)) {
            return $value;
        }
        $out = [];
        foreach ($value as $k => $v) {
            if (is_string($k) && in_array($k, $dynamicKeys, true) && is_string($v) && $v !== '') {
                $out[$k] = '<dyn>';
            } else {
                $out[$k] = self::scrub($v, $dynamicKeys);
            }
        }

        return $out;
    }

    public function test_resource_readings(): void
    {
        $ref = $this->reference('readings');
        [$bonds] = $this->makeEnv();
        $res = new ReadingsResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';

        $unauthPost = $res->handle('POST', '/', ['sensor_id' => 's1', 'metric' => 'temp', 'value' => 21.5]);
        $unauthGet = $res->handle('GET', '/');
        $badBody = $res->handle('POST', '/', ['sensor_id' => '', 'metric' => 'temp', 'value' => 'hot'], [], ['userId' => $userA]);
        $badDate = $res->handle('POST', '/', ['sensor_id' => 's1', 'metric' => 'temp', 'value' => 20, 'recorded_at' => '2025-02-29'], [], ['userId' => $userA]);
        $badBulkEmpty = $res->handle('POST', '/bulk', ['readings' => []], [], ['userId' => $userA]);
        $badQuery = $res->handle('GET', '/', [], ['granularity' => 'weekly'], ['userId' => $userA]);

        $single = $res->handle('POST', '/', [
            'sensor_id' => 'sensor-1',
            'metric' => 'temperature',
            'value' => 22.5,
            'unit' => 'C',
            'recorded_at' => '2026-06-01T10:02:00.000Z',
            'metadata' => ['room' => 'lab'],
        ], [], ['userId' => $userA]);

        $bulk = $res->handle('POST', '/bulk', [
            'readings' => [
                ['sensor_id' => 'sensor-1', 'metric' => 'temperature', 'value' => 24.5, 'unit' => 'C', 'recorded_at' => '2026-06-01T10:04:00.000Z'],
                ['sensor_id' => 'sensor-1', 'metric' => 'temperature', 'value' => 26, 'unit' => 'C', 'recorded_at' => '2026-06-01T10:12:00.000Z'],
                ['sensor_id' => 'sensor-2', 'metric' => 'humidity', 'value' => 55, 'unit' => '%', 'recorded_at' => '2026-06-01T11:05:00.000Z'],
            ],
        ], [], ['userId' => $userA]);

        $res->handle('POST', '/', [
            'sensor_id' => 'sensor-1',
            'metric' => 'temperature',
            'value' => 99,
            'recorded_at' => '2026-06-01T10:03:00.000Z',
        ], [], ['userId' => $userB]);

        $listAllA = $res->handle('GET', '/', [], [], ['userId' => $userA]);
        $listBySensor = $res->handle('GET', '/', [], ['sensor_id' => 'sensor-1', 'metric' => 'temperature'], ['userId' => $userA]);
        $listRange = $res->handle('GET', '/', [], ['from' => '2026-06-01T10:03:00.000Z', 'to' => '2026-06-01T10:15:00.000Z'], ['userId' => $userA]);
        $listLimited = $res->handle('GET', '/', [], ['limit' => '2'], ['userId' => $userA]);
        $listB = $res->handle('GET', '/', [], [], ['userId' => $userB]);

        self::assertSame($ref['countA'], $res->countReadings($userA));
        self::assertSame($ref['countB'], $res->countReadings($userB));

        $cases = [
            'unauthPost' => $unauthPost,
            'unauthGet' => $unauthGet,
            'badBody' => $badBody,
            'badDate' => $badDate,
            'badBulkEmpty' => $badBulkEmpty,
            'badQuery' => $badQuery,
            'single' => $single,
            'bulk' => $bulk,
            'listAllA' => $listAllA,
            'listBySensor' => $listBySensor,
            'listRange' => $listRange,
            'listLimited' => $listLimited,
            'listB' => $listB,
        ];

        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "readings.{$name} status");
            if ($ref[$name]['status'] >= 400) {
                self::assertArrayHasKey('error', $actual['body'], "readings.{$name} error");
            } else {
                self::assertSame(self::scrub($ref[$name]['body']), self::scrub($actual['body']), "readings.{$name} body");
            }
        }

        // Verify PHP's 5min, hour, and day SQLite bucket aggregations (min/max/avg/sum/count)
        $agg5m = $res->handle('GET', '/', [], ['sensor_id' => 'sensor-1', 'granularity' => '5min'], ['userId' => $userA]);
        self::assertSame(200, $agg5m['status']);
        self::assertSame([
            [
                'bucket_at' => '2026-06-01T10:00:00.000Z',
                'metric' => 'temperature',
                'sensor_id' => 'sensor-1',
                'min' => 22.5,
                'max' => 24.5,
                'avg' => 23.5,
                'sum' => 47,
                'count' => 2,
            ],
            [
                'bucket_at' => '2026-06-01T10:10:00.000Z',
                'metric' => 'temperature',
                'sensor_id' => 'sensor-1',
                'min' => 26,
                'max' => 26,
                'avg' => 26,
                'sum' => 26,
                'count' => 1,
            ],
        ], $agg5m['body']);

        $aggHour = $res->handle('GET', '/', [], ['granularity' => 'hour'], ['userId' => $userA]);
        self::assertSame(200, $aggHour['status']);
        self::assertCount(2, $aggHour['body']);
        self::assertSame('2026-06-01T10:00:00.000Z', $aggHour['body'][0]['bucket_at']);
        self::assertSame(3, $aggHour['body'][0]['count']);
        self::assertSame(73, $aggHour['body'][0]['sum']);

        $aggDay = $res->handle('GET', '/', [], ['sensor_id' => 'sensor-1', 'granularity' => 'day'], ['userId' => $userA]);
        self::assertSame(200, $aggDay['status']);
        self::assertSame('2026-06-01T00:00:00.000Z', $aggDay['body'][0]['bucket_at']);
        self::assertSame(22.5, $aggDay['body'][0]['min']);
        self::assertSame(26, $aggDay['body'][0]['max']);
        self::assertSame(3, $aggDay['body'][0]['count']);
    }

    public function test_resource_status_page(): void
    {
        $ref = $this->reference('status-page');
        [$bonds, $pool] = $this->makeEnv();
        $res = new StatusPageResource($bonds);
        $res->createTables();

        $admin = ['userId' => '11111111-1111-4111-8111-111111111111', 'role' => 'admin'];
        $user = ['userId' => '22222222-2222-4222-8222-222222222222'];

        $statusEmpty = $res->handle('GET', '/status');

        $createUnauth = $res->handle('POST', '/status/services', ['name' => 'API', 'url' => 'https://api.example.com']);
        $createNonAdmin = $res->handle('POST', '/status/services', ['name' => 'API', 'url' => 'https://api.example.com'], [], $user);
        $createBadUrl = $res->handle('POST', '/status/services', ['name' => 'API', 'url' => 'https://user:pass@api.example.com'], [], $admin);
        $createFtpUrl = $res->handle('POST', '/status/services', ['name' => 'FTP', 'url' => 'ftp://files.example.com'], [], $admin);

        $svcApi = $res->handle('POST', '/status/services', [
            'name' => 'API',
            'url' => 'https://api.example.com/health',
            'groupName' => 'Core',
        ], [], $admin);
        $apiId = (string) $svcApi['body']['props']['id'];

        $svcWeb = $res->handle('POST', '/status/services', [
            'name' => 'Web',
            'url' => 'https://www.example.com',
            'method' => 'HEAD',
            'expectedStatus' => 204,
        ], [], $admin);
        $webId = (string) $svcWeb['body']['props']['id'];

        $svcDisabled = $res->handle('POST', '/status/services', [
            'name' => 'Staging',
            'url' => 'https://staging.example.com',
            'enabled' => false,
        ], [], $admin);

        $pool->insert(
            'INSERT INTO "checks" ("id", "serviceId", "status", "httpStatus", "latencyMs", "checkedAt") VALUES (?, ?, ?, ?, ?, ?)',
            ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', $apiId, 'up', 200, 42, '2026-06-01T10:00:00.000Z'],
        );
        $pool->insert(
            'INSERT INTO "checks" ("id", "serviceId", "status", "httpStatus", "latencyMs", "checkedAt") VALUES (?, ?, ?, ?, ?, ?)',
            ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', $webId, 'up', 204, 18, '2026-06-01T10:00:00.000Z'],
        );
        $statusOperational = $res->handle('GET', '/status');

        $pool->insert(
            'INSERT INTO "checks" ("id", "serviceId", "status", "httpStatus", "latencyMs", "checkedAt") VALUES (?, ?, ?, ?, ?, ?)',
            ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', $webId, 'degraded', 204, 950, '2026-06-01T10:05:00.000Z'],
        );
        $statusDegraded = $res->handle('GET', '/status');

        $pool->insert(
            'INSERT INTO "checks" ("id", "serviceId", "status", "httpStatus", "latencyMs", "error", "checkedAt") VALUES (?, ?, ?, ?, ?, ?, ?)',
            ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', $apiId, 'down', 503, 120, 'Service Unavailable', '2026-06-01T10:10:00.000Z'],
        );
        $statusDown = $res->handle('GET', '/status');

        $listServices = $res->handle('GET', '/status/services');
        $getServiceApi = $res->handle('GET', "/status/services/{$apiId}");
        $getServiceMissing = $res->handle('GET', '/status/services/99999999-9999-4999-8999-999999999999');

        $updateNonAdmin = $res->handle('PATCH', "/status/services/{$apiId}", ['name' => 'Hacked'], [], $user);
        $updateApi = $res->handle('PATCH', "/status/services/{$apiId}", ['name' => 'API Primary', 'timeoutMs' => 5000], [], $admin);

        $incBadService = $res->handle('POST', '/status/incidents', [
            'serviceId' => '99999999-9999-4999-8999-999999999999',
            'title' => 'Missing',
            'severity' => 'major',
            'status' => 'investigating',
            'startedAt' => '2026-06-01T10:10:00.000Z',
        ], [], $admin);

        $inc1 = $res->handle('POST', '/status/incidents', [
            'serviceId' => $apiId,
            'title' => 'API 503 outage',
            'description' => 'Investigating upstream timeout',
            'severity' => 'critical',
            'status' => 'investigating',
            'startedAt' => '2026-06-01T10:10:00.000Z',
        ], [], $admin);
        $inc1Id = (string) $inc1['body']['props']['id'];

        $inc2 = $res->handle('POST', '/status/incidents', [
            'serviceId' => $webId,
            'title' => 'Slow responses',
            'severity' => 'minor',
            'status' => 'monitoring',
            'startedAt' => '2026-06-01T10:05:00.000Z',
        ], [], $admin);

        $listIncAll = $res->handle('GET', '/status/incidents');
        $listIncFiltered = $res->handle('GET', '/status/incidents', [], ['status' => 'investigating']);

        $resolveInc1 = $res->handle('PATCH', "/status/incidents/{$inc1Id}", [
            'status' => 'resolved',
            'resolvedAt' => '2026-06-01T10:30:00.000Z',
        ], [], $admin);

        $pool->insert(
            'INSERT INTO "uptimeWindows" ("id", "serviceId", "window", "uptimePct", "totalChecks", "upChecks", "avgLatencyMs") VALUES (?, ?, ?, ?, ?, ?, ?)',
            ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', $apiId, '24h', 99.5, 200, 199, 45.25],
        );
        $pool->insert(
            'INSERT INTO "uptimeWindows" ("id", "serviceId", "window", "uptimePct", "totalChecks", "upChecks", "avgLatencyMs") VALUES (?, ?, ?, ?, ?, ?, ?)',
            ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', $webId, '24h', 100, 200, 200, 22.5],
        );

        $uptimeAll = $res->handle('GET', '/status/uptime');
        $uptimeApi = $res->handle('GET', '/status/uptime', [], ['serviceId' => $apiId]);

        $deleteNonAdmin = $res->handle('DELETE', "/status/services/{$apiId}", [], [], $user);
        $deleteApi = $res->handle('DELETE', "/status/services/{$apiId}", [], [], $admin);
        $getApiAfterDel = $res->handle('GET', "/status/services/{$apiId}");
        $uptimeAfterDel = $res->handle('GET', '/status/uptime', [], ['serviceId' => $apiId]);

        // uptimeAll orders by random UUID serviceId; sort both by uptimePct for deterministic parity
        self::assertSame($ref['uptimeAll']['status'], $uptimeAll['status']);
        $refUptimeSorted = $ref['uptimeAll']['body'];
        $actUptimeSorted = $uptimeAll['body'];
        usort($refUptimeSorted, static fn (array $a, array $b): int => $a['uptimePct'] <=> $b['uptimePct']);
        usort($actUptimeSorted, static fn (array $a, array $b): int => $a['uptimePct'] <=> $b['uptimePct']);
        self::assertSame(self::scrub($refUptimeSorted), self::scrub($actUptimeSorted));

        $cases = [
            'statusEmpty' => $statusEmpty,
            'createUnauth' => $createUnauth,
            'createNonAdmin' => $createNonAdmin,
            'createBadUrl' => $createBadUrl,
            'createFtpUrl' => $createFtpUrl,
            'svcApi' => $svcApi,
            'svcWeb' => $svcWeb,
            'svcDisabled' => $svcDisabled,
            'statusOperational' => $statusOperational,
            'statusDegraded' => $statusDegraded,
            'statusDown' => $statusDown,
            'listServices' => $listServices,
            'getServiceApi' => $getServiceApi,
            'getServiceMissing' => $getServiceMissing,
            'updateNonAdmin' => $updateNonAdmin,
            'updateApi' => $updateApi,
            'incBadService' => $incBadService,
            'inc1' => $inc1,
            'inc2' => $inc2,
            'listIncAll' => $listIncAll,
            'listIncFiltered' => $listIncFiltered,
            'resolveInc1' => $resolveInc1,
            'uptimeApi' => $uptimeApi,
            'deleteNonAdmin' => $deleteNonAdmin,
            'deleteApi' => $deleteApi,
            'getApiAfterDel' => $getApiAfterDel,
            'uptimeAfterDel' => $uptimeAfterDel,
        ];

        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "status-page.{$name} status");
            if (isset($ref[$name]['body']['errorKey'])) {
                self::assertSame($ref[$name]['body']['errorKey'], $actual['body']['errorKey'] ?? null, "status-page.{$name} errorKey");
            } else {
                self::assertSame(self::scrub($ref[$name]['body']), self::scrub($actual['body']), "status-page.{$name} body");
            }
        }
    }

    public function test_resource_tag(): void
    {
        $ref = $this->reference('tag');
        [$bonds] = $this->makeEnv();
        $res = new TagResource($bonds);
        $res->createTables();

        $admin = ['userId' => '11111111-1111-4111-8111-111111111111', 'isAdmin' => true];
        $userA = ['userId' => '22222222-2222-4222-8222-222222222222'];
        $userB = ['userId' => '33333333-3333-4333-8333-333333333333'];
        $proj1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
        $proj2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

        $createUnauth = $res->handle('POST', '/tags', ['name' => 'TypeScript']);
        $createNonAdmin = $res->handle('POST', '/tags', ['name' => 'TypeScript'], [], $userA);
        $createEmpty = $res->handle('POST', '/tags', ['name' => '   '], [], $admin);
        $createInvalid = $res->handle('POST', '/tags', ['name' => '!!!'], [], $admin);

        $tTs = $res->handle('POST', '/tags', ['name' => 'TypeScript', 'color' => '#3178c6', 'description' => 'Typed JS'], [], $admin);
        $tsId = (string) $tTs['body']['id'];
        $tTsDup = $res->handle('POST', '/tags', ['name' => 'TypeScript'], [], $admin);
        $tsDupId = (string) $tTsDup['body']['id'];
        $tRust = $res->handle('POST', '/tags', ['name' => 'Rust', 'color' => '#dea584'], [], $admin);
        $rustId = (string) $tRust['body']['id'];

        $list = $res->handle('GET', '/tags');
        $readTs = $res->handle('GET', "/tags/{$tsId}");
        $readMissing = $res->handle('GET', '/tags/99999999-9999-4999-8999-999999999999');

        $updateNonAdmin = $res->handle('PATCH', "/tags/{$tsId}", ['description' => 'Nope'], [], $userA);
        $updateAdmin = $res->handle('PATCH', "/tags/{$tsId}", ['description' => 'TypeScript language'], [], $admin);

        $addNoResolver = $res->handle('POST', "/project/{$proj1}/tags", ['tagId' => $tsId], [], $userA);

        $res->registerOwnershipResolver(
            'project',
            static fn (array $ctx): bool => ($ctx['resourceId'] === $proj1 || $ctx['resourceId'] === $proj2) && $ctx['userId'] === $userA['userId'],
        );

        $addNonOwner = $res->handle('POST', "/project/{$proj1}/tags", ['tagId' => $tsId], [], $userB);
        $addMissingTagId = $res->handle('POST', "/project/{$proj1}/tags", [], [], $userA);
        $addUnknownTag = $res->handle('POST', "/project/{$proj1}/tags", ['tagId' => '99999999-9999-4999-8999-999999999999'], [], $userA);

        $addTsP1 = $res->handle('POST', "/project/{$proj1}/tags", ['tagId' => $tsId], [], $userA);
        $addTsP1Dup = $res->handle('POST', "/project/{$proj1}/tags", ['tagId' => $tsId], [], $userA);
        usleep(5000);
        $addTsP2 = $res->handle('POST', "/project/{$proj2}/tags", ['tagId' => $tsId], [], $userA);
        $addRustP1 = $res->handle('POST', "/project/{$proj1}/tags", ['tagId' => $rustId], [], $userA);

        $popular = $res->handle('GET', '/tags/popular', [], ['limit' => '10']);
        self::assertSame(200, $popular['status']);
        self::assertSame([
            ['id' => $tsId, 'name' => 'TypeScript', 'slug' => 'typescript', 'color' => '#3178c6', 'count' => 2],
            ['id' => $rustId, 'name' => 'Rust', 'slug' => 'rust', 'color' => '#dea584', 'count' => 1],
            ['id' => $tsDupId, 'name' => 'TypeScript', 'slug' => 'typescript-2', 'color' => null, 'count' => 0],
        ], $popular['body']);

        $bySlugAll = $res->handle('GET', '/tags/typescript/resources');
        $bySlugFiltered = $res->handle('GET', '/tags/typescript/resources', [], ['resourceType' => 'article']);
        $bySlugMissing = $res->handle('GET', '/tags/nope/resources');

        $removeNonOwner = $res->handle('DELETE', "/project/{$proj1}/tags/{$rustId}", [], [], $userB);
        $removeOwner = $res->handle('DELETE', "/project/{$proj1}/tags/{$rustId}", [], [], $userA);
        $removeMissingAssoc = $res->handle('DELETE', "/project/{$proj1}/tags/{$rustId}", [], [], $userA);

        $deleteNonAdmin = $res->handle('DELETE', "/tags/{$tsDupId}", [], [], $userA);
        $deleteAdmin = $res->handle('DELETE', "/tags/{$tsDupId}", [], [], $admin);
        $readAfterDel = $res->handle('GET', "/tags/{$tsDupId}");

        $cases = [
            'createUnauth' => $createUnauth,
            'createNonAdmin' => $createNonAdmin,
            'createEmpty' => $createEmpty,
            'createInvalid' => $createInvalid,
            'tTs' => $tTs,
            'tTsDup' => $tTsDup,
            'tRust' => $tRust,
            'list' => $list,
            'readTs' => $readTs,
            'readMissing' => $readMissing,
            'updateNonAdmin' => $updateNonAdmin,
            'updateAdmin' => $updateAdmin,
            'addNoResolver' => $addNoResolver,
            'addNonOwner' => $addNonOwner,
            'addMissingTagId' => $addMissingTagId,
            'addUnknownTag' => $addUnknownTag,
            'addTsP1' => $addTsP1,
            'addTsP1Dup' => $addTsP1Dup,
            'addTsP2' => $addTsP2,
            'addRustP1' => $addRustP1,
            'bySlugAll' => $bySlugAll,
            'bySlugFiltered' => $bySlugFiltered,
            'bySlugMissing' => $bySlugMissing,
            'removeNonOwner' => $removeNonOwner,
            'removeOwner' => $removeOwner,
            'removeMissingAssoc' => $removeMissingAssoc,
            'deleteNonAdmin' => $deleteNonAdmin,
            'deleteAdmin' => $deleteAdmin,
            'readAfterDel' => $readAfterDel,
        ];

        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "tag.{$name} status");
            if (isset($ref[$name]['body']['errorKey'])) {
                self::assertSame($ref[$name]['body']['errorKey'], $actual['body']['errorKey'] ?? null, "tag.{$name} errorKey");
            } else {
                self::assertSame(self::scrub($ref[$name]['body']), self::scrub($actual['body']), "tag.{$name} body");
            }
        }
    }

    public function test_resource_template(): void
    {
        $ref = $this->reference('template');
        [$bonds] = $this->makeEnv();
        $res = new TemplateResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';

        $unauth = $res->handle('POST', '/resource-templates', []);
        $badSlug = $res->handle('POST', '/resource-templates', [
            'resourceType' => 'doc',
            'slug' => 'BAD SLUG',
            'name' => 'X',
            'snapshot' => [],
        ], [], ['userId' => $userA]);

        $privTpl = $res->handle('POST', '/resource-templates', [
            'resourceType' => 'doc',
            'slug' => 'private-memo',
            'name' => 'Private Memo',
            'description' => 'Internal template',
            'snapshot' => ['title' => 'Memo: {{topic}}', 'owner' => '{{author}}', 'count' => 3, 'flags' => ['{{env}}']],
            'variables' => [
                ['name' => 'topic', 'required' => true],
                ['name' => 'author', 'defaultValue' => 'Anonymous'],
                ['name' => 'env', 'defaultValue' => 'prod'],
            ],
            'tags' => ['internal', 'memo'],
            'isPublic' => false,
        ], [], ['userId' => $userA]);
        $privId = (string) $privTpl['body']['id'];
        usleep(5000);

        $pubTpl = $res->handle('POST', '/resource-templates', [
            'resourceType' => 'doc',
            'slug' => 'meeting-notes',
            'name' => 'Meeting Notes',
            'snapshot' => ['heading' => 'Notes for {{ project }}', 'attendees' => ['{{host}}', '{{guest}}'], 'done' => false],
            'variables' => [
                ['name' => 'project', 'defaultValue' => 'General'],
                ['name' => 'host', 'required' => true],
                ['name' => 'secret_code', 'required' => true],
            ],
            'tags' => ['meeting', 'public'],
            'isPublic' => true,
        ], [], ['userId' => $userA]);
        $pubId = (string) $pubTpl['body']['id'];

        $dupConflict = $res->handle('POST', '/resource-templates', [
            'resourceType' => 'doc',
            'slug' => 'meeting-notes',
            'name' => 'Dup',
            'snapshot' => [],
        ], [], ['userId' => $userB]);

        $listA = $res->handle('GET', '/resource-templates', [], [], ['userId' => $userA]);
        $listB = $res->handle('GET', '/resource-templates', [], [], ['userId' => $userB]);
        $listBAskingA = $res->handle('GET', '/resource-templates', [], ['createdBy' => $userA], ['userId' => $userB]);
        $listAPublicOnly = $res->handle('GET', '/resource-templates', [], ['publicOnly' => 'true'], ['userId' => $userA]);
        $listTagFilter = $res->handle('GET', '/resource-templates', [], ['tags' => 'memo'], ['userId' => $userA]);

        $readPrivA = $res->handle('GET', "/resource-templates/{$privId}", [], [], ['userId' => $userA]);
        $readPrivB = $res->handle('GET', "/resource-templates/{$privId}", [], [], ['userId' => $userB]);
        $readPubB = $res->handle('GET', "/resource-templates/{$pubId}", [], [], ['userId' => $userB]);

        $updatePubB = $res->handle('PATCH', "/resource-templates/{$pubId}", ['name' => 'Hijacked'], [], ['userId' => $userB]);
        $updatePubA = $res->handle('PATCH', "/resource-templates/{$pubId}", ['name' => 'Meeting Notes v2'], [], ['userId' => $userA]);
        $updateNoopA = $res->handle('PATCH', "/resource-templates/{$pubId}", [], [], ['userId' => $userA]);

        $instPrivB = $res->handle('POST', "/resource-templates/{$privId}/instantiate", ['variables' => ['topic' => 'Secret']], [], ['userId' => $userB]);
        $instPubB = $res->handle('POST', "/resource-templates/{$pubId}/instantiate", ['variables' => ['host' => 'Alice', 'guest' => null]], [], ['userId' => $userB]);
        $instBadVars = $res->handle('POST', "/resource-templates/{$pubId}/instantiate", ['variables' => ['host' => ['nested' => true]]], [], ['userId' => $userB]);

        $deleteB = $res->handle('DELETE', "/resource-templates/{$pubId}", [], [], ['userId' => $userB]);
        $deleteA = $res->handle('DELETE', "/resource-templates/{$pubId}", [], [], ['userId' => $userA]);
        $readAfterDel = $res->handle('GET', "/resource-templates/{$pubId}", [], [], ['userId' => $userA]);

        $cases = [
            'unauth' => $unauth,
            'badSlug' => $badSlug,
            'privTpl' => $privTpl,
            'pubTpl' => $pubTpl,
            'dupConflict' => $dupConflict,
            'listA' => $listA,
            'listB' => $listB,
            'listBAskingA' => $listBAskingA,
            'listAPublicOnly' => $listAPublicOnly,
            'listTagFilter' => $listTagFilter,
            'readPrivA' => $readPrivA,
            'readPrivB' => $readPrivB,
            'readPubB' => $readPubB,
            'updatePubB' => $updatePubB,
            'updatePubA' => $updatePubA,
            'updateNoopA' => $updateNoopA,
            'instPrivB' => $instPrivB,
            'instPubB' => $instPubB,
            'instBadVars' => $instBadVars,
            'deleteB' => $deleteB,
            'deleteA' => $deleteA,
            'readAfterDel' => $readAfterDel,
        ];

        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "template.{$name} status");
            if (isset($ref[$name]['body']['errorKey'])) {
                self::assertSame($ref[$name]['body']['errorKey'], $actual['body']['errorKey'] ?? null, "template.{$name} errorKey");
            } else {
                self::assertSame(self::scrub($ref[$name]['body']), self::scrub($actual['body']), "template.{$name} body");
            }
        }
    }

    public function test_streak(): void
    {
        $ref = $this->reference('streak');
        [$bonds] = $this->makeEnv();
        $res = new StreakResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $cfg = ['activity_kind' => 'lesson', 'reset_after_hours' => 24, 'freezes_per_period' => 1];

        self::assertSame($ref['zeroBefore'], $res->getStreak($userA, 'lesson'));
        self::assertSame($ref['r0'], $res->recordActivity($userA, $cfg, '2026-06-01T08:00:00.000Z'));
        self::assertSame($ref['rSame'], $res->recordActivity($userA, $cfg, '2026-06-01T14:00:00.000Z'));
        self::assertSame($ref['rOld'], $res->recordActivity($userA, $cfg, '2026-06-01T10:00:00.000Z'));
        self::assertSame($ref['rDay2'], $res->recordActivity($userA, $cfg, '2026-06-02T15:00:00.000Z'));
        self::assertSame($ref['rDay3'], $res->recordActivity($userA, $cfg, '2026-06-03T16:00:00.000Z'));
        self::assertSame($ref['rGapFreeze'], $res->recordActivity($userA, $cfg, '2026-06-05T18:00:00.000Z'));
        self::assertSame($ref['rGapReset'], $res->recordActivity($userA, $cfg, '2026-06-07T20:00:00.000Z'));

        self::assertSame($ref['auditFresh'], $res->auditStreak($userA, $cfg, '2026-06-08T10:00:00.000Z'));
        self::assertSame($ref['auditStale'], $res->auditStreak($userA, $cfg, '2026-06-10T00:00:00.000Z'));
        self::assertSame($ref['afterAudit'], $res->getStreak($userA, 'lesson'));

        $httpUnauth = $res->handle('GET', '/streaks/login');
        $httpReadEmpty = $res->handle('GET', '/streaks/login', [], [], ['userId' => $userA]);
        $httpRecord = $res->handle('POST', '/streaks/login', [
            'when' => '2099-01-01T00:00:00.000Z',
            'freezes_per_period' => 99,
        ], [], ['userId' => $userA]);
        $httpFreezeNoResolver = $res->handle('POST', '/streaks/login/freeze', [], [], ['userId' => $userA]);

        $res->setConfigResolver(static fn (array $_ctx): array => ['reset_after_hours' => 24, 'freezes_per_period' => 1]);
        $httpFreeze1 = $res->handle('POST', '/streaks/login/freeze', [], [], ['userId' => $userA]);
        $httpFreeze2Cap = $res->handle('POST', '/streaks/login/freeze', [], [], ['userId' => $userA]);
        $httpReadAfter = $res->handle('GET', '/streaks/login', [], [], ['userId' => $userA]);

        $dynKeys = ['last_activity_date'];
        $cases = [
            'httpUnauth' => $httpUnauth,
            'httpReadEmpty' => $httpReadEmpty,
            'httpRecord' => $httpRecord,
            'httpFreezeNoResolver' => $httpFreezeNoResolver,
            'httpFreeze1' => $httpFreeze1,
            'httpFreeze2Cap' => $httpFreeze2Cap,
            'httpReadAfter' => $httpReadAfter,
        ];
        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "streak.{$name} status");
            if (isset($ref[$name]['body']['errorKey'])) {
                self::assertSame($ref[$name]['body']['errorKey'], $actual['body']['errorKey'] ?? null, "streak.{$name} errorKey");
            } else {
                self::assertSame(self::scrub($ref[$name]['body'], $dynKeys), self::scrub($actual['body'], $dynKeys), "streak.{$name} body");
            }
        }
    }

    public function test_trash(): void
    {
        $ref = $this->reference('trash');
        [$bonds] = $this->makeEnv();
        $res = new TrashResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';
        $admin = ['userId' => '99999999-9999-4999-8999-999999999999', 'role' => 'admin'];

        $unauth = $res->handle('POST', '/doc/d1/trash', ['snapshot' => ['title' => 'A']]);
        $badTtl = $res->handle('POST', '/doc/d1/trash', ['snapshot' => ['title' => 'A'], 'ttlMs' => -5], [], ['userId' => $userA]);

        $tr1 = $res->handle('POST', '/doc/d1/trash', [
            'snapshot' => ['id' => 'd1', 'title' => 'Doc One'],
            'reason' => 'User deleted',
            'ttlMs' => 60_000,
        ], [], ['userId' => $userA]);
        $tr1Id = (string) $tr1['body']['id'];
        usleep(5000);

        $tr2 = $res->handle('POST', '/note/n1/trash', [
            'snapshot' => ['id' => 'n1', 'body' => 'Note One'],
        ], [], ['userId' => $userA]);
        $tr2Id = (string) $tr2['body']['id'];
        usleep(5000);

        $trB = $res->handle('POST', '/doc/d2/trash', [
            'snapshot' => ['id' => 'd2', 'title' => 'Bob Doc'],
        ], [], ['userId' => $userB]);

        $listA = $res->handle('GET', '/trash', [], [], ['userId' => $userA]);
        $listASpoofB = $res->handle('GET', '/trash', [], ['userId' => $userB], ['userId' => $userA]);
        $listAdminAll = $res->handle('GET', '/trash', [], [], $admin, true);
        $listAdminFilterB = $res->handle('GET', '/trash', [], ['userId' => $userB], $admin, true);
        $countA = $res->handle('GET', '/trash/count', [], [], ['userId' => $userA]);
        $countAdminAll = $res->handle('GET', '/trash/count', [], [], $admin, true);

        $readOwn = $res->handle('GET', "/trash/{$tr1Id}", [], [], ['userId' => $userA]);
        $readOther = $res->handle('GET', "/trash/{$tr1Id}", [], [], ['userId' => $userB]);
        $readAdmin = $res->handle('GET', "/trash/{$tr1Id}", [], [], $admin, true);

        $restoreOther = $res->handle('POST', "/trash/{$tr1Id}/restore", [], [], ['userId' => $userB]);
        $restoreNoHandler = $res->handle('POST', "/trash/{$tr1Id}/restore", [], [], ['userId' => $userA]);

        /** @var list<array{snapshot:mixed,resourceId:string}> $restoredSnapshots */
        $restoredSnapshots = [];
        $res->registerRestoreCallback('doc', static function (mixed $snapshot, array $item) use (&$restoredSnapshots): void {
            $restoredSnapshots[] = ['snapshot' => $snapshot, 'resourceId' => (string) $item['resourceId']];
        });
        $restoreOk = $res->handle('POST', "/trash/{$tr1Id}/restore", [], [], ['userId' => $userA]);
        self::assertSame($ref['restoredSnapshots'], $restoredSnapshots);
        $restoreAgain = $res->handle('POST', "/trash/{$tr1Id}/restore", [], [], ['userId' => $userA]);

        $purgeOther = $res->handle('POST', "/trash/{$tr2Id}/purge", [], [], ['userId' => $userB]);
        $purgeOk = $res->handle('POST', "/trash/{$tr2Id}/purge", [], [], ['userId' => $userA]);
        $purgeAgain = $res->handle('POST', "/trash/{$tr2Id}/purge", [], [], ['userId' => $userA]);

        $listAActiveAfter = $res->handle('GET', '/trash', [], [], ['userId' => $userA]);
        $listAIncludeInactive = $res->handle('GET', '/trash', [], ['includeInactive' => 'true'], ['userId' => $userA]);

        $expRow = $res->trashItem([
            'resourceType' => 'temp',
            'resourceId' => 't1',
            'userId' => $userA,
            'snapshot' => ['x' => 1],
            'ttlMs' => 1000,
        ]);
        self::assertSame($ref['purgeExpiredCount'], $res->purgeExpired(gmdate('Y-m-d\TH:i:s.000\Z', time() + 60)));
        self::assertSame($ref['purgeHardOk'], $res->purgeItemHard((string) $expRow['id']));
        self::assertSame($ref['deleteForResource'], $res->deleteTrashForResource('doc', 'd2'));

        $cases = [
            'unauth' => $unauth,
            'badTtl' => $badTtl,
            'tr1' => $tr1,
            'tr2' => $tr2,
            'trB' => $trB,
            'listA' => $listA,
            'listASpoofB' => $listASpoofB,
            'listAdminAll' => $listAdminAll,
            'listAdminFilterB' => $listAdminFilterB,
            'countA' => $countA,
            'countAdminAll' => $countAdminAll,
            'readOwn' => $readOwn,
            'readOther' => $readOther,
            'readAdmin' => $readAdmin,
            'restoreOther' => $restoreOther,
            'restoreNoHandler' => $restoreNoHandler,
            'restoreOk' => $restoreOk,
            'restoreAgain' => $restoreAgain,
            'purgeOther' => $purgeOther,
            'purgeOk' => $purgeOk,
            'purgeAgain' => $purgeAgain,
            'listAActiveAfter' => $listAActiveAfter,
            'listAIncludeInactive' => $listAIncludeInactive,
        ];

        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "trash.{$name} status");
            if (isset($ref[$name]['body']['errorKey'])) {
                self::assertSame($ref[$name]['body']['errorKey'], $actual['body']['errorKey'] ?? null, "trash.{$name} errorKey");
            } else {
                self::assertSame(self::scrub($ref[$name]['body']), self::scrub($actual['body']), "trash.{$name} body");
            }
        }
    }
}
