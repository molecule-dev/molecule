<?php

declare(strict_types=1);

namespace Molecule\Tests;

use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Database\SQLiteConnection;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Providers\SqliteStore;
use Molecule\Resources\ApiKeyResource;
use Molecule\Resources\DeviceAuthTokenResource;
use Molecule\Resources\EventTypeResource;
use Molecule\Resources\FirmwareResource;
use Molecule\Resources\MedicationResource;
use Molecule\Resources\MeetingResource;
use PDO;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class ResourceWave6AOpsHealthTest extends TestCase
{
    /** @return array<string,mixed> */
    private function runNode(string $target): array
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(['node', __DIR__.'/../integration/published/resource-wave6a-ops-health.mjs', $target], null, ['LOG_LEVEL' => 'silent']);
        $out = $node->mustRun()->getOutput();

        /** @var array<string,mixed> $decoded */
        $decoded = json_decode($out, true, flags: JSON_THROW_ON_ERROR);

        return $decoded;
    }

    /** @return array{bonds:Bonds,db:Database,pool:SQLiteConnection} */
    private function sqliteEnv(): array
    {
        $bonds = new Bonds;
        $bonds->bond('logger', new class
        {
            public function trace(string $m, mixed ...$a): void {}

            public function debug(string $m, mixed ...$a): void {}

            public function info(string $m, mixed ...$a): void {}

            public function warn(string $m, mixed ...$a): void {}

            public function error(string $m, mixed ...$a): void {}
        });
        $pool = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
        $db = new Database($bonds);
        $db->setPool($pool);
        $db->setStore(new SqliteStore($pool));

        return ['bonds' => $bonds, 'db' => $db, 'pool' => $pool];
    }

    public function test_resource_api_key(): void
    {
        $ref = $this->runNode('resource-api-key');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        ApiKeyResource::installSchema($pool);
        $apiKey = new ApiKeyResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $future = new DateTimeImmutable('2099-01-01T00:00:00.000Z', new DateTimeZone('UTC'));
        $past = new DateTimeImmutable('2020-01-01T00:00:00.000Z', new DateTimeZone('UTC'));

        $resMeta = ApiKeyResource::resource();
        $utils = [
            'defaultPrefix' => ApiKeyResource::DEFAULT_PREFIX,
            'plaintextBytes' => ApiKeyResource::PLAINTEXT_BYTES,
            'maskedTailLength' => ApiKeyResource::MASKED_TAIL_LENGTH,
            'hashSample' => ApiKeyResource::hashPlaintextToken('tok_demo_aaaa_1111'),
            'maskInferred' => ApiKeyResource::maskPlaintextToken('tok_demo_aaaaaaaa1111'),
            'maskOverride' => ApiKeyResource::maskPlaintextToken('tok_demo_aaaaaaaa1111', 'custom_'),
            'maskFallback' => ApiKeyResource::maskPlaintextToken('opaque1234'),
            'cteSame' => ApiKeyResource::constantTimeEqual('abc123', 'abc123'),
            'cteDiff' => ApiKeyResource::constantTimeEqual('abc123', 'abc124'),
            'cteLen' => ApiKeyResource::constantTimeEqual('abc123', 'abc1234'),
            'resourceName' => $resMeta['name'],
            'tableName' => $resMeta['tableName'],
        ];

        $created = $apiKey->createApiKey([
            'user_id' => $u1,
            'name' => 'CI deploy',
            'scopes' => ['deploy:write', 'read'],
            'prefix' => 'sk_live_',
            'expires_at' => $future,
        ]);
        $verified1 = $apiKey->verifyApiKey($created['plaintext']);
        $verifiedWrong = $apiKey->verifyApiKey('tok_demo_wrong_0000');
        $apiKey->recordApiKeyUse((string) $created['apiKey']['id']);
        $verifiedAfterUse = $apiKey->verifyApiKey($created['plaintext']);

        $rotated = $apiKey->rotateApiKey((string) $created['apiKey']['id']);
        $verifyOldAfterRotate = $apiKey->verifyApiKey($created['plaintext']);
        $verifyNewAfterRotate = $apiKey->verifyApiKey($rotated['plaintext']);

        $rotateMissingErr = null;
        try {
            $apiKey->rotateApiKey('00000000-0000-4000-8000-000000000000');
        } catch (RuntimeException $e) {
            $rotateMissingErr = $e->getMessage();
        }

        $apiKey->revokeApiKey((string) $rotated['apiKey']['id']);
        $verifyAfterRevoke = $apiKey->verifyApiKey($rotated['plaintext']);

        $expired = $apiKey->createApiKey([
            'user_id' => $u1,
            'name' => 'Expired key',
            'expires_at' => $past,
        ]);
        $verifyExpired = $apiKey->verifyApiKey($expired['plaintext']);

        $actual = [
            'utils' => $utils,
            'createdPrefixOk' => str_starts_with($created['plaintext'], 'sk_live_'),
            'createdMaskMatches' => $created['apiKey']['masked'] === ApiKeyResource::maskPlaintextToken($created['plaintext'], 'sk_live_'),
            'createdHashMatches' => $created['apiKey']['hashed_token'] === ApiKeyResource::hashPlaintextToken($created['plaintext']),
            'createdMeta' => [
                'user_id' => $created['apiKey']['user_id'],
                'name' => $created['apiKey']['name'],
                'scopes' => $created['apiKey']['scopes'],
                'version' => $created['apiKey']['version'],
                'last_used_at' => $created['apiKey']['last_used_at'],
                'revoked_at' => $created['apiKey']['revoked_at'],
                'expires_at' => $created['apiKey']['expires_at'],
            ],
            'verified1Match' => $verified1 !== null && $verified1['id'] === $created['apiKey']['id'] && $verified1['name'] === 'CI deploy',
            'verifiedWrong' => $verifiedWrong,
            'lastUsedSetAfterRecord' => $verifiedAfterUse !== null && $verifiedAfterUse['last_used_at'] !== null,
            'rotatedDistinctId' => $rotated['apiKey']['id'] !== $created['apiKey']['id'],
            'rotatedDefaultPrefix' => str_starts_with($rotated['plaintext'], 'sk_'),
            'rotatedInherited' => [
                'user_id' => $rotated['apiKey']['user_id'],
                'name' => $rotated['apiKey']['name'],
                'scopes' => $rotated['apiKey']['scopes'],
                'expires_at' => $rotated['apiKey']['expires_at'],
            ],
            'verifyOldAfterRotate' => $verifyOldAfterRotate,
            'verifyNewAfterRotateMatch' => $verifyNewAfterRotate !== null && $verifyNewAfterRotate['id'] === $rotated['apiKey']['id'],
            'rotateMissingErr' => $rotateMissingErr,
            'verifyAfterRevoke' => $verifyAfterRevoke,
            'verifyExpired' => $verifyExpired,
        ];

        $this->assertSame($ref, $actual);
    }

    public function test_resource_device_auth_token(): void
    {
        $ref = $this->runNode('resource-device-auth-token');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        DeviceAuthTokenResource::installSchema($pool);
        $tokens = new DeviceAuthTokenResource($bonds);

        $d1 = '33333333-1234-4234-8234-333333333333';
        $future = new DateTimeImmutable('2099-01-01T00:00:00.000Z', new DateTimeZone('UTC'));
        $past = new DateTimeImmutable('2020-01-01T00:00:00.000Z', new DateTimeZone('UTC'));

        $resMeta = DeviceAuthTokenResource::resource();
        $utils = [
            'defaultPrefix' => DeviceAuthTokenResource::DEFAULT_PREFIX,
            'plaintextBytes' => DeviceAuthTokenResource::PLAINTEXT_BYTES,
            'maskedTailLength' => DeviceAuthTokenResource::MASKED_TAIL_LENGTH,
            'hashSample' => DeviceAuthTokenResource::hashPlaintextToken('dvt_demo_aaaa_1111'),
            'maskInferred' => DeviceAuthTokenResource::maskPlaintextToken('dvt_demo_aaaaaaaa1111'),
            'maskOverride' => DeviceAuthTokenResource::maskPlaintextToken('dvt_demo_aaaaaaaa1111', 'iot_'),
            'maskFallback' => DeviceAuthTokenResource::maskPlaintextToken('opaque9876'),
            'cteSame' => DeviceAuthTokenResource::constantTimeEqual('xyz', 'xyz'),
            'cteDiff' => DeviceAuthTokenResource::constantTimeEqual('xyz', 'xyw'),
            'cteLen' => DeviceAuthTokenResource::constantTimeEqual('xyz', 'xyzw'),
            'resourceName' => $resMeta['name'],
            'tableName' => $resMeta['tableName'],
        ];

        $issued = $tokens->issueToken([
            'device_id' => $d1,
            'scopes' => ['telemetry:write'],
            'prefix' => 'dvt_live_',
            'expires_at' => $future,
        ]);
        $verified1 = $tokens->verifyToken($issued['plaintext']);
        $verifiedWrong = $tokens->verifyToken('dvt_live_bogus');

        $tokens->recordTokenUse((string) $issued['token']['id'], '192.0.2.42');
        $afterIp = $tokens->verifyToken($issued['plaintext']);
        $tokens->recordTokenUse((string) $issued['token']['id']);
        $afterNoIp = $tokens->verifyToken($issued['plaintext']);

        $rotated = $tokens->rotateToken((string) $issued['token']['id']);
        $verifyOldAfterRotate = $tokens->verifyToken($issued['plaintext']);
        $verifyNewAfterRotate = $tokens->verifyToken($rotated['plaintext']);
        $listed = $tokens->listTokens($d1);

        $rotateMissingErr = null;
        try {
            $tokens->rotateToken('00000000-0000-4000-8000-000000000000');
        } catch (RuntimeException $e) {
            $rotateMissingErr = $e->getMessage();
        }

        $tokens->revokeToken((string) $rotated['token']['id']);
        $verifyAfterRevoke = $tokens->verifyToken($rotated['plaintext']);

        $expired = $tokens->issueToken([
            'device_id' => $d1,
            'expires_at' => $past,
        ]);
        $verifyExpired = $tokens->verifyToken($expired['plaintext']);

        $actual = [
            'utils' => $utils,
            'issuedPrefixOk' => str_starts_with($issued['plaintext'], 'dvt_live_'),
            'issuedMaskMatches' => $issued['token']['masked'] === DeviceAuthTokenResource::maskPlaintextToken($issued['plaintext'], 'dvt_live_'),
            'issuedHashMatches' => $issued['token']['hashed_token'] === DeviceAuthTokenResource::hashPlaintextToken($issued['plaintext']),
            'issuedMeta' => [
                'device_id' => $issued['token']['device_id'],
                'scopes' => $issued['token']['scopes'],
                'version' => $issued['token']['version'],
                'last_used_at' => $issued['token']['last_used_at'],
                'last_used_ip' => $issued['token']['last_used_ip'],
                'revoked_at' => $issued['token']['revoked_at'],
                'expires_at' => $issued['token']['expires_at'],
            ],
            'verified1Match' => $verified1 !== null && $verified1['id'] === $issued['token']['id'],
            'verifiedWrong' => $verifiedWrong,
            'afterIpLastUsedSet' => $afterIp !== null && $afterIp['last_used_at'] !== null,
            'afterIpAddr' => $afterIp['last_used_ip'] ?? null,
            'afterNoIpPreservesIp' => $afterNoIp['last_used_ip'] ?? null,
            'rotatedDistinctId' => $rotated['token']['id'] !== $issued['token']['id'],
            'rotatedDefaultPrefix' => str_starts_with($rotated['plaintext'], 'dvt_'),
            'rotatedInherited' => [
                'device_id' => $rotated['token']['device_id'],
                'scopes' => $rotated['token']['scopes'],
                'expires_at' => $rotated['token']['expires_at'],
            ],
            'verifyOldAfterRotate' => $verifyOldAfterRotate,
            'verifyNewAfterRotateMatch' => $verifyNewAfterRotate !== null && $verifyNewAfterRotate['id'] === $rotated['token']['id'],
            'listedCount' => count($listed),
            'listedRevokedCount' => count(array_filter($listed, static fn (array $t): bool => $t['revoked_at'] !== null)),
            'rotateMissingErr' => $rotateMissingErr,
            'verifyAfterRevoke' => $verifyAfterRevoke,
            'verifyExpired' => $verifyExpired,
        ];

        $this->assertSame($ref, $actual);
    }

    public function test_resource_event_type(): void
    {
        $ref = $this->runNode('resource-event-type');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        EventTypeResource::installSchema($pool);
        $et = new EventTypeResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';

        $unauth = $et->dispatch('GET', '/', [], [], null);
        $badSlug = $et->dispatch('POST', '/', ['name' => 'Bad', 'slug' => 'Bad Slug!'], [], $u1);
        $badRules = $et->dispatch('PUT', '/availability/rules', [
            ['day_of_week' => 1, 'start_minute' => 600, 'end_minute' => 540, 'timezone' => 'UTC'],
        ], [], $u1);
        $badDate = $et->dispatch('GET', '/by-slug/intro-call/availability', [], ['date' => '2026-02-31'], null);

        $setRules = $et->dispatch('PUT', '/availability/rules', [
            ['day_of_week' => 1, 'start_minute' => 540, 'end_minute' => 720, 'timezone' => 'America/New_York'],
        ], [], $u1);
        $getRules = $et->dispatch('GET', '/availability/rules', [], [], $u1);

        $created = $et->dispatch('POST', '/', [
            'name' => 'Intro Call',
            'slug' => 'intro-call',
            'duration_minutes' => 30,
            'buffer_after_minutes' => 15,
            'location_kind' => 'video',
            'location_value' => ['provider' => 'zoom'],
        ], [], $u1);
        $et1Id = (string) $created['body']['id'];

        $dupCreate = $et->dispatch('POST', '/', ['name' => 'Dup', 'slug' => 'intro-call'], [], $u1);

        $bySlug = $et->dispatch('GET', '/by-slug/intro-call', [], [], null);
        $availMon = $et->dispatch('GET', '/by-slug/intro-call/availability', [], ['date' => '2026-06-15'], null);
        $availTue = $et->dispatch('GET', '/by-slug/intro-call/availability', [], ['date' => '2026-06-16'], null);

        $getOther = $et->dispatch('GET', "/{$et1Id}", [], [], $u2);
        $putOther = $et->dispatch('PUT', "/{$et1Id}", ['name' => 'Hack'], [], $u2);
        $delOther = $et->dispatch('DELETE', "/{$et1Id}", [], [], $u2);

        $deactivated = $et->dispatch('PUT', "/{$et1Id}", ['is_active' => false], [], $u1);
        $bySlugInactive = $et->dispatch('GET', '/by-slug/intro-call', [], [], null);
        $availInactive = $et->dispatch('GET', '/by-slug/intro-call/availability', [], ['date' => '2026-06-15'], null);
        $ownerList = $et->dispatch('GET', '/', [], [], $u1);

        $second = $et->dispatch('POST', '/', ['name' => 'Second Call', 'slug' => 'second-call'], [], $u1);
        $dupUpdate = $et->dispatch('PUT', '/'.((string) $second['body']['id']), ['slug' => 'intro-call'], [], $u1);

        $deleted = $et->dispatch('DELETE', "/{$et1Id}", [], [], $u1);
        $afterDelete = $et->dispatch('GET', "/{$et1Id}", [], [], $u1);

        $actual = [
            'unauth' => ['status' => $unauth['status'], 'error' => $unauth['body']['error'] ?? null],
            'badSlugStatus' => $badSlug['status'],
            'badRulesStatus' => $badRules['status'],
            'badDateStatus' => $badDate['status'],
            'rulesCount' => count($setRules['body']),
            'getRulesCount' => count($getRules['body']),
            'rule0' => [
                'day_of_week' => $getRules['body'][0]['day_of_week'],
                'start_minute' => $getRules['body'][0]['start_minute'],
                'end_minute' => $getRules['body'][0]['end_minute'],
                'timezone' => $getRules['body'][0]['timezone'],
            ],
            'createdStatus' => $created['status'],
            'createdFields' => [
                'name' => $created['body']['name'],
                'slug' => $created['body']['slug'],
                'duration_minutes' => $created['body']['duration_minutes'],
                'buffer_before_minutes' => $created['body']['buffer_before_minutes'],
                'buffer_after_minutes' => $created['body']['buffer_after_minutes'],
                'min_notice_minutes' => $created['body']['min_notice_minutes'],
                'location_kind' => $created['body']['location_kind'],
                'is_active' => (bool) $created['body']['is_active'],
                'requires_confirmation' => (bool) $created['body']['requires_confirmation'],
            ],
            'dupCreate' => ['status' => $dupCreate['status'], 'error' => $dupCreate['body']['error'] ?? null],
            'bySlugStatus' => $bySlug['status'],
            'bySlugName' => $bySlug['body']['eventType']['name'] ?? null,
            'availMon' => [
                'status' => $availMon['status'],
                'duration_minutes' => $availMon['body']['duration_minutes'],
                'slots' => $availMon['body']['slots'],
            ],
            'availTueCount' => count($availTue['body']['slots']),
            'ownership' => [
                'getOther' => $getOther['status'],
                'putOther' => $putOther['status'],
                'delOther' => $delOther['status'],
            ],
            'deactivatedActive' => (bool) $deactivated['body']['is_active'],
            'bySlugInactive' => ['status' => $bySlugInactive['status'], 'error' => $bySlugInactive['body']['error'] ?? null],
            'availInactive' => ['status' => $availInactive['status'], 'error' => $availInactive['body']['error'] ?? null],
            'ownerListCount' => count($ownerList['body']),
            'dupUpdate' => ['status' => $dupUpdate['status'], 'error' => $dupUpdate['body']['error'] ?? null],
            'deletedStatus' => $deleted['status'],
            'afterDelete' => ['status' => $afterDelete['status'], 'error' => $afterDelete['body']['error'] ?? null],
        ];

        $this->assertSame($ref, $actual);
    }

    public function test_resource_firmware(): void
    {
        $ref = $this->runNode('resource-firmware');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        FirmwareResource::installSchema($pool);
        $pdo = $pool->getPdo();
        $pdo->exec('CREATE TABLE iot_devices (id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL, firmware_version TEXT, updated_at TEXT)');
        $pdo->exec('CREATE TABLE fleets (id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL, name TEXT NOT NULL)');
        $pdo->exec('CREATE TABLE fleet_memberships (id TEXT PRIMARY KEY NOT NULL, fleet_id TEXT NOT NULL, device_id TEXT NOT NULL)');
        $pdo->exec('CREATE TABLE device_commands (id TEXT PRIMARY KEY NOT NULL, device_id TEXT NOT NULL, command_type TEXT NOT NULL, payload TEXT, priority TEXT, status TEXT, result TEXT, error_message TEXT, acknowledged_at TEXT, completed_at TEXT, created_at TEXT, updated_at TEXT)');

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';
        $d1 = 'aaaaaaaa-1234-4234-8234-111111111111';
        $d2 = 'bbbbbbbb-1234-4234-8234-222222222222';
        $d3 = 'cccccccc-1234-4234-8234-333333333333';
        $fleet1 = 'dddddddd-1234-4234-8234-444444444444';
        $mem1 = 'eeeeeeee-1234-4234-8234-555555555555';

        $pool->insert('INSERT INTO iot_devices (id, owner_id, firmware_version) VALUES (?, ?, ?)', [$d1, $u1, '1.0.0']);
        $pool->insert('INSERT INTO iot_devices (id, owner_id, firmware_version) VALUES (?, ?, ?)', [$d2, $u1, '1.0.0']);
        $pool->insert('INSERT INTO iot_devices (id, owner_id, firmware_version) VALUES (?, ?, ?)', [$d3, $u2, '1.0.0']);
        $pool->insert('INSERT INTO fleets (id, owner_id, name) VALUES (?, ?, ?)', [$fleet1, $u1, 'Prod']);
        $pool->insert('INSERT INTO fleet_memberships (id, fleet_id, device_id) VALUES (?, ?, ?)', [$mem1, $fleet1, $d2]);

        $fw = new FirmwareResource($bonds);

        $unauth = $fw->dispatch('GET', '/', [], [], null);
        $badUrl = $fw->dispatch('POST', '/', [
            'version' => '2.0.0',
            'device_type' => 'sensor',
            'download_url' => 'not-a-url',
        ], [], $u1);
        $created = $fw->dispatch('POST', '/', [
            'version' => '2.0.0',
            'device_type' => 'sensor',
            'download_url' => 'https://cdn.example.com/fw-2.0.0.bin',
            'checksum' => 'sha256:abc',
            'file_size' => 4096,
        ], [], $u1);
        $fwId = (string) $created['body']['id'];

        $getOther = $fw->dispatch('GET', "/{$fwId}", [], [], $u2);
        $rolloutDraft = $fw->dispatch('POST', '/rollouts', [
            'firmware_id' => $fwId,
            'device_ids' => [$d1],
        ], [], $u1);

        $updated = $fw->dispatch('PUT', "/{$fwId}", ['release_notes' => 'Security patch'], [], $u1);
        $published = $fw->dispatch('POST', "/{$fwId}/publish", [], [], $u1);

        $rolloutNoTargets = $fw->dispatch('POST', '/rollouts', [
            'firmware_id' => $fwId,
            'device_ids' => [$d3],
        ], [], $u1);

        $rollout = $fw->dispatch('POST', '/rollouts', [
            'firmware_id' => $fwId,
            'device_ids' => [$d1, $d3],
            'fleet_id' => $fleet1,
            'strategy' => 'canary',
        ], [], $u1);
        $rolloutId = (string) $rollout['body']['id'];

        $cmdRows = array_map(
            static fn (object $r): array => (array) $r,
            $pool->select('SELECT device_id, command_type, priority, status FROM device_commands ORDER BY device_id ASC'),
        );
        $listedRollouts = $fw->dispatch('GET', '/rollouts/list', [], ['firmware_id' => $fwId], $u1);

        $statusNoAuth = $fw->dispatch('POST', "/rollouts/{$rolloutId}/devices/{$d1}/status", ['status' => 'completed'], [], null, null);
        $statusMismatch = $fw->dispatch('POST', "/rollouts/{$rolloutId}/devices/{$d1}/status", ['status' => 'completed'], [], null, ['deviceId' => $d2, 'ownerId' => $u1]);
        $statusMissingTask = $fw->dispatch('POST', "/rollouts/00000000-0000-4000-8000-000000000000/devices/{$d1}/status", ['status' => 'completed'], [], null, ['deviceId' => $d1, 'ownerId' => $u1]);

        $d1InProg = $fw->dispatch('POST', "/rollouts/{$rolloutId}/devices/{$d1}/status", ['status' => 'in_progress'], [], null, ['deviceId' => $d1, 'ownerId' => $u1]);
        $d1Done = $fw->dispatch('POST', "/rollouts/{$rolloutId}/devices/{$d1}/status", ['status' => 'completed'], [], null, ['deviceId' => $d1, 'ownerId' => $u1]);
        $midRollout = $fw->dispatch('GET', '/rollouts/list', [], ['firmware_id' => $fwId], $u1);

        $d2Fail = $fw->dispatch('POST', "/rollouts/{$rolloutId}/devices/{$d2}/status", ['status' => 'failed', 'error_message' => 'Checksum mismatch'], [], null, ['deviceId' => $d2, 'ownerId' => $u1]);
        $finalRollout = $fw->dispatch('GET', '/rollouts/list', [], ['firmware_id' => $fwId], $u1);

        /** @var object{firmware_version:string} $d1Row */
        $d1Row = $pool->selectOne('SELECT firmware_version FROM iot_devices WHERE id = ?', [$d1]);
        /** @var object{firmware_version:string} $d2Row */
        $d2Row = $pool->selectOne('SELECT firmware_version FROM iot_devices WHERE id = ?', [$d2]);

        $rollout2 = $fw->dispatch('POST', '/rollouts', ['firmware_id' => $fwId, 'device_ids' => [$d2]], [], $u1);
        $rollout2Id = (string) $rollout2['body']['id'];
        $fw->dispatch('POST', "/rollouts/{$rollout2Id}/devices/{$d2}/status", ['status' => 'completed'], [], null, ['deviceId' => $d2, 'ownerId' => $u1]);
        $completedRollouts = $fw->dispatch('GET', '/rollouts/list', [], ['status' => 'completed'], $u1);

        $actual = [
            'unauth' => ['status' => $unauth['status'], 'error' => $unauth['body']['error'] ?? null],
            'badUrlStatus' => $badUrl['status'],
            'created' => [
                'status' => $created['status'],
                'version' => $created['body']['version'],
                'file_size' => $created['body']['file_size'],
                'fwStatus' => $created['body']['status'],
            ],
            'getOther' => ['status' => $getOther['status'], 'error' => $getOther['body']['error'] ?? null],
            'rolloutDraft' => ['status' => $rolloutDraft['status'], 'error' => $rolloutDraft['body']['error'] ?? null],
            'updatedNotes' => $updated['body']['release_notes'],
            'published' => [
                'status' => $published['status'],
                'fwStatus' => $published['body']['status'],
                'hasReleasedAt' => $published['body']['released_at'] !== null,
            ],
            'rolloutNoTargets' => ['status' => $rolloutNoTargets['status'], 'error' => $rolloutNoTargets['body']['error'] ?? null],
            'rollout' => [
                'status' => $rollout['status'],
                'strategy' => $rollout['body']['strategy'],
                'rolloutStatus' => $rollout['body']['status'],
                'target_count' => $rollout['body']['target_count'],
                'device_ids' => $rollout['body']['device_ids'],
                'progress_percent' => $rollout['body']['progress_percent'],
            ],
            'commands' => $cmdRows,
            'listedRolloutsCount' => count($listedRollouts['body']),
            'statusNoAuth' => [
                'status' => $statusNoAuth['status'],
                'error' => $statusNoAuth['body']['error'] ?? null,
                'cacheControl' => $statusNoAuth['headers']['Cache-Control'] ?? null,
            ],
            'statusMismatch' => ['status' => $statusMismatch['status'], 'error' => $statusMismatch['body']['error'] ?? null],
            'statusMissingTask' => ['status' => $statusMissingTask['status'], 'error' => $statusMissingTask['body']['error'] ?? null],
            'd1InProg' => ['status' => $d1InProg['status'], 'body' => $d1InProg['body']],
            'd1Done' => ['status' => $d1Done['status'], 'body' => $d1Done['body']],
            'midRollout' => [
                'completed_count' => $midRollout['body'][0]['completed_count'],
                'failed_count' => $midRollout['body'][0]['failed_count'],
                'progress_percent' => $midRollout['body'][0]['progress_percent'],
                'status' => $midRollout['body'][0]['status'],
            ],
            'd2Fail' => ['status' => $d2Fail['status'], 'body' => $d2Fail['body']],
            'finalRollout' => [
                'completed_count' => $finalRollout['body'][0]['completed_count'],
                'failed_count' => $finalRollout['body'][0]['failed_count'],
                'progress_percent' => $finalRollout['body'][0]['progress_percent'],
                'status' => $finalRollout['body'][0]['status'],
            ],
            'd1FwVersion' => $d1Row->firmware_version,
            'd2FwVersionAfterFail' => $d2Row->firmware_version,
            'completedRolloutStatus' => $completedRollouts['body'][0]['status'] ?? null,
            'completedRolloutProgress' => $completedRollouts['body'][0]['progress_percent'] ?? null,
        ];

        $this->assertSame($ref, $actual);
    }

    public function test_resource_medication(): void
    {
        $ref = $this->runNode('resource-medication');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        MedicationResource::installSchema($pool);
        $med = new MedicationResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';

        $unauth = $med->dispatch('GET', '/', [], [], null);
        $badTime = $med->dispatch('POST', '/', ['name' => 'Metformin', 'dosage' => '500 mg', 'times_of_day' => ['9am']], [], $u1);
        $badStart = $med->dispatch('POST', '/', ['name' => 'Metformin', 'dosage' => '500 mg', 'start_date' => '2026-02-31'], [], $u1);
        $emptyAdherence = $med->dispatch('GET', '/adherence', [], ['from' => '2026-06-01', 'to' => '2026-06-30'], $u1);
        $badAdherence = $med->dispatch('GET', '/adherence', [], ['from' => '2026-02-31'], $u1);

        $created = $med->dispatch('POST', '/', [
            'name' => 'Metformin',
            'dosage' => '500 mg',
            'frequency' => 'twice_daily',
            'times_of_day' => ['08:00', '20:00'],
            'start_date' => '2026-06-01',
        ], [], $u1);
        $medId = (string) $created['body']['id'];

        $getOther = $med->dispatch('GET', "/{$medId}", [], [], $u2);
        $logOther = $med->dispatch('POST', "/{$medId}/logs", ['status' => 'taken'], [], $u2);
        $listLogsOther = $med->dispatch('GET', "/{$medId}/logs", [], [], $u2);

        $updated = $med->dispatch('PUT', "/{$medId}", ['dosage' => '1000 mg', 'is_active' => false], [], $u1);
        $ownerList = $med->dispatch('GET', '/', [], [], $u1);

        $med->dispatch('POST', "/{$medId}/logs", ['status' => 'taken', 'taken_at' => '2026-06-10T08:00:00.000Z'], [], $u1);
        $med->dispatch('POST', "/{$medId}/logs", ['status' => 'taken', 'taken_at' => '2026-06-10T20:00:00.000Z'], [], $u1);
        $med->dispatch('POST', "/{$medId}/logs", ['status' => 'missed', 'taken_at' => '2026-06-11T08:00:00.000Z'], [], $u1);
        $med->dispatch('POST', "/{$medId}/logs", ['status' => 'skipped', 'taken_at' => '2026-06-11T20:00:00.000Z'], [], $u1);

        $logs = $med->dispatch('GET', "/{$medId}/logs", [], ['from' => '2026-06-10T00:00:00.000Z', 'to' => '2026-06-11T23:59:59.000Z'], $u1);
        $badLogQuery = $med->dispatch('GET', "/{$medId}/logs", [], ['from' => 'not-a-date'], $u1);
        $adherence = $med->dispatch('GET', '/adherence', [], ['from' => '2026-06-10T00:00:00.000Z', 'to' => '2026-06-11T23:59:59.000Z'], $u1);

        $deleted = $med->dispatch('DELETE', "/{$medId}", [], [], $u1);
        $afterDelete = $med->dispatch('GET', "/{$medId}", [], [], $u1);

        $actual = [
            'unauth' => ['status' => $unauth['status'], 'error' => $unauth['body']['error'] ?? null],
            'badTimeStatus' => $badTime['status'],
            'badStartStatus' => $badStart['status'],
            'emptyAdherence' => ['status' => $emptyAdherence['status'], 'body' => $emptyAdherence['body']],
            'badAdherence' => ['status' => $badAdherence['status'], 'body' => $badAdherence['body']],
            'created' => [
                'status' => $created['status'],
                'name' => $created['body']['name'],
                'dosage' => $created['body']['dosage'],
                'frequency' => $created['body']['frequency'],
                'times_of_day' => $created['body']['times_of_day'],
                'is_active' => (bool) $created['body']['is_active'],
            ],
            'ownership' => [
                'getOther' => $getOther['status'],
                'logOther' => $logOther['status'],
                'listLogsOther' => $listLogsOther['status'],
            ],
            'updated' => [
                'status' => $updated['status'],
                'dosage' => $updated['body']['dosage'],
                'is_active' => (bool) $updated['body']['is_active'],
            ],
            'ownerListCount' => count($ownerList['body']),
            'logStatusesDesc' => array_map(static fn (array $l): string => (string) $l['status'], $logs['body']),
            'badLogQuery' => ['status' => $badLogQuery['status'], 'body' => $badLogQuery['body']],
            'adherence' => ['status' => $adherence['status'], 'body' => $adherence['body']],
            'deletedStatus' => $deleted['status'],
            'afterDelete' => ['status' => $afterDelete['status'], 'error' => $afterDelete['body']['error'] ?? null],
        ];

        $this->assertSame($ref, $actual);
    }

    public function test_resource_meeting(): void
    {
        $ref = $this->runNode('resource-meeting');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        MeetingResource::installSchema($pool);
        $meeting = new MeetingResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';

        $unauth = $meeting->dispatch('GET', '/', [], [], null);
        $badTitle = $meeting->dispatch('POST', '/', ['title' => ''], [], $u1);
        $badEmail = $meeting->dispatch('POST', '/', ['title' => 'Sync', 'attendees' => [['name' => 'Alice', 'email' => 'not-an-email']]], [], $u1);
        $badDate = $meeting->dispatch('POST', '/', ['title' => 'Sync', 'scheduled_at' => '2026-02-31'], [], $u1);
        $invalidUuid = $meeting->dispatch('GET', '/not-a-uuid', [], [], $u1);

        $m1 = $meeting->dispatch('POST', '/', [
            'title' => 'Sprint Planning',
            'scheduled_at' => '2026-08-01T10:00:00.000Z',
            'attendees' => [['name' => 'Alice', 'email' => 'alice@example.com']],
        ], [], $u1);
        $m1Id = (string) $m1['body']['id'];
        $m2 = $meeting->dispatch('POST', '/', ['title' => 'Ad-hoc Notes'], [], $u1);

        $listAll = $meeting->dispatch('GET', '/', [], [], $u1);
        $listScheduled = $meeting->dispatch('GET', '/', [], ['status' => 'scheduled'], $u1);

        $updated = $meeting->dispatch('PUT', "/{$m1Id}", [
            'started_at' => '2026-08-01T10:00:00.000Z',
            'ended_at' => '2026-08-01T10:45:30.000Z',
            'status' => 'completed',
            'summary' => 'Aligned on Q3',
        ], [], $u1);

        $getOther = $meeting->dispatch('GET', "/{$m1Id}", [], [], $u2);
        $itemsOther = $meeting->dispatch('GET', "/{$m1Id}/action-items", [], [], $u2);

        $item1 = $meeting->dispatch('POST', "/{$m1Id}/action-items", [
            'description' => 'Send recap',
            'assignee' => 'Alice',
            'due_date' => '2026-08-05',
        ], [], $u1);
        $item1Id = (string) $item1['body']['id'];
        $itemsList = $meeting->dispatch('GET', "/{$m1Id}/action-items", [], [], $u1);
        $itemUpdated = $meeting->dispatch('PUT', "/{$m1Id}/action-items/{$item1Id}", ['is_completed' => true], [], $u1);
        $badItemUuid = $meeting->dispatch('PUT', "/{$m1Id}/action-items/not-a-uuid", ['is_completed' => true], [], $u1);
        $itemOther = $meeting->dispatch('PUT', "/{$m1Id}/action-items/{$item1Id}", ['is_completed' => false], [], $u2);
        $itemDeleted = $meeting->dispatch('DELETE', "/{$m1Id}/action-items/{$item1Id}", [], [], $u1);
        $itemsAfterDel = $meeting->dispatch('GET', "/{$m1Id}/action-items", [], [], $u1);

        $deleted = $meeting->dispatch('DELETE', "/{$m1Id}", [], [], $u1);
        $afterDelete = $meeting->dispatch('GET', "/{$m1Id}", [], [], $u1);

        $actual = [
            'unauth' => ['status' => $unauth['status'], 'error' => $unauth['body']['error'] ?? null],
            'validation' => [
                'badTitle' => $badTitle['status'],
                'badEmail' => $badEmail['status'],
                'badDate' => $badDate['status'],
            ],
            'invalidUuid' => ['status' => $invalidUuid['status'], 'error' => $invalidUuid['body']['error'] ?? null],
            'm1' => [
                'status' => $m1['status'],
                'meetingStatus' => $m1['body']['status'],
                'duration_seconds' => $m1['body']['duration_seconds'],
                'attendees' => $m1['body']['attendees'],
            ],
            'm2' => ['status' => $m2['status'], 'meetingStatus' => $m2['body']['status']],
            'listAllTotal' => $listAll['body']['total'],
            'listScheduledTotal' => $listScheduled['body']['total'],
            'updated' => [
                'status' => $updated['status'],
                'meetingStatus' => $updated['body']['status'],
                'duration_seconds' => $updated['body']['duration_seconds'],
                'summary' => $updated['body']['summary'],
            ],
            'ownership' => ['getOther' => $getOther['status'], 'itemsOther' => $itemsOther['status']],
            'item1' => [
                'status' => $item1['status'],
                'description' => $item1['body']['description'],
                'assignee' => $item1['body']['assignee'],
                'due_date' => $item1['body']['due_date'],
                'is_completed' => (bool) $item1['body']['is_completed'],
            ],
            'itemsListCount' => count($itemsList['body']),
            'itemUpdated' => ['status' => $itemUpdated['status'], 'is_completed' => (bool) $itemUpdated['body']['is_completed']],
            'badItemUuid' => ['status' => $badItemUuid['status'], 'error' => $badItemUuid['body']['error'] ?? null],
            'itemOther' => ['status' => $itemOther['status'], 'error' => $itemOther['body']['error'] ?? null],
            'itemDeletedStatus' => $itemDeleted['status'],
            'itemsAfterDelCount' => count($itemsAfterDel['body']),
            'deletedStatus' => $deleted['status'],
            'afterDelete' => ['status' => $afterDelete['status'], 'error' => $afterDelete['body']['error'] ?? null],
        ];

        $this->assertSame($ref, $actual);
    }
}
