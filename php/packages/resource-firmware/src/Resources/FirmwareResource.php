<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Database\Connection;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\DataStore;
use Molecule\Core\I18n;
use PDO;
use RuntimeException;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * Owner-scoped firmware versions and OTA rollouts with per-device update tasks and status reporting (`@molecule/api-resource-firmware`).
 */
final readonly class FirmwareResource
{
    public const string FW_TABLE = 'firmware_versions';

    public const string ROLLOUT_TABLE = 'firmware_rollouts';

    public const string TASK_TABLE = 'firmware_update_tasks';

    public const string DEVICE_TABLE = 'iot_devices';

    public const string FLEET_TABLE = 'fleets';

    public const string FLEET_MEMBERSHIP_TABLE = 'fleet_memberships';

    public const string COMMAND_TABLE = 'device_commands';

    /** @var list<string> */
    public const array FIRMWARE_STATUSES = ['draft', 'published', 'deprecated'];

    /** @var list<string> */
    public const array ROLLOUT_STRATEGIES = ['immediate', 'canary', 'gradual'];

    /** @var list<string> */
    public const array ROLLOUT_STATUSES = ['pending', 'active', 'completed', 'failed', 'canceled'];

    /** @var list<string> */
    public const array TASK_STATUSES = ['pending', 'in_progress', 'completed', 'failed'];

    private Database $database;

    private I18n $i18n;

    /** @var (Closure(Request):?array{deviceId:string,ownerId:string})|null */
    private ?Closure $resolveDeviceAuth;

    /** @param (callable(Request):?array{deviceId:string,ownerId:string})|null $resolveDeviceAuth */
    public function __construct(private Bonds $bonds, ?callable $resolveDeviceAuth = null, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
        $this->resolveDeviceAuth = $resolveDeviceAuth !== null ? $resolveDeviceAuth(...) : null;
    }

    public static function schemaSql(): string
    {
        return <<<'SQL'
CREATE TABLE IF NOT EXISTS "firmware_versions" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "device_type" TEXT NOT NULL,
  "release_notes" TEXT NOT NULL DEFAULT '',
  "download_url" TEXT,
  "checksum" TEXT,
  "file_size" INTEGER NOT NULL DEFAULT 0 CHECK ("file_size" >= 0),
  "status" TEXT NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'published', 'deprecated')),
  "released_at" TEXT,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "idx_firmware_versions_owner_status" ON "firmware_versions" ("owner_id", "status");
CREATE INDEX IF NOT EXISTS "idx_firmware_versions_owner_device_type" ON "firmware_versions" ("owner_id", "device_type");

CREATE TABLE IF NOT EXISTS "firmware_rollouts" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "firmware_id" TEXT NOT NULL REFERENCES "firmware_versions" ("id"),
  "fleet_id" TEXT,
  "device_ids" TEXT NOT NULL DEFAULT '[]',
  "strategy" TEXT NOT NULL DEFAULT 'immediate' CHECK ("strategy" IN ('immediate', 'canary', 'gradual')),
  "status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('pending', 'active', 'completed', 'failed', 'canceled')),
  "target_count" INTEGER NOT NULL DEFAULT 0 CHECK ("target_count" >= 0),
  "completed_count" INTEGER NOT NULL DEFAULT 0 CHECK ("completed_count" >= 0),
  "failed_count" INTEGER NOT NULL DEFAULT 0 CHECK ("failed_count" >= 0),
  "progress_percent" INTEGER NOT NULL DEFAULT 0 CHECK ("progress_percent" BETWEEN 0 AND 100),
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "idx_firmware_rollouts_owner_status" ON "firmware_rollouts" ("owner_id", "status");
CREATE INDEX IF NOT EXISTS "idx_firmware_rollouts_firmware" ON "firmware_rollouts" ("firmware_id");

CREATE TABLE IF NOT EXISTS "firmware_update_tasks" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "rollout_id" TEXT NOT NULL REFERENCES "firmware_rollouts" ("id"),
  "firmware_id" TEXT NOT NULL REFERENCES "firmware_versions" ("id"),
  "device_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'in_progress', 'completed', 'failed')),
  "error_message" TEXT,
  "completed_at" TEXT,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "idx_firmware_tasks_rollout_device" ON "firmware_update_tasks" ("rollout_id", "device_id");
CREATE INDEX IF NOT EXISTS "idx_firmware_tasks_firmware" ON "firmware_update_tasks" ("firmware_id");
CREATE INDEX IF NOT EXISTS "idx_firmware_tasks_device" ON "firmware_update_tasks" ("device_id");
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    public static function isUuid(string $value): bool
    {
        return preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $value) === 1;
    }

    /**
     * @param  array{device_type?:string,status?:string,page?:int,limit?:int}  $filters
     * @return list<array<string,mixed>>
     */
    public function listFirmwareForOwner(string $userId, array $filters = []): array
    {
        $where = [['field' => 'owner_id', 'operator' => '=', 'value' => $userId]];
        if (isset($filters['device_type']) && $filters['device_type'] !== '') {
            $where[] = ['field' => 'device_type', 'operator' => '=', 'value' => $filters['device_type']];
        }
        if (isset($filters['status']) && $filters['status'] !== '') {
            $where[] = ['field' => 'status', 'operator' => '=', 'value' => $filters['status']];
        }
        $limit = $filters['limit'] ?? 50;
        $page = $filters['page'] ?? 1;

        $rows = $this->store()->findMany(self::FW_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'created_at', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => ($page - 1) * $limit,
        ]);

        return array_map(self::normalizeFirmware(...), $rows);
    }

    /** @return array<string,mixed>|null */
    public function getFirmwareForOwner(string $userId, string $id): ?array
    {
        if (! self::isUuid($id)) {
            return null;
        }
        $row = $this->store()->findById(self::FW_TABLE, strtolower($id));
        if ($row === null || ($row['owner_id'] ?? null) !== $userId) {
            return null;
        }

        return self::normalizeFirmware($row);
    }

    /**
     * @param  array{version:string,device_type:string,release_notes?:string,download_url?:?string,checksum?:?string,file_size?:int}  $input
     * @return array<string,mixed>|null
     */
    public function createFirmwareForOwner(string $userId, array $input): ?array
    {
        $now = self::isoNow();
        $result = $this->store()->create(self::FW_TABLE, [
            'owner_id' => $userId,
            'version' => $input['version'],
            'device_type' => $input['device_type'],
            'release_notes' => $input['release_notes'] ?? '',
            'download_url' => $input['download_url'] ?? null,
            'checksum' => $input['checksum'] ?? null,
            'file_size' => $input['file_size'] ?? 0,
            'status' => 'draft',
            'released_at' => null,
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        return is_array($result['data'] ?? null) ? self::normalizeFirmware($result['data']) : null;
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateFirmwareForOwner(string $userId, string $id, array $patch): ?array
    {
        $existing = $this->getFirmwareForOwner($userId, $id);
        if ($existing === null) {
            return null;
        }
        $mutable = ['release_notes', 'download_url', 'checksum', 'file_size', 'status'];
        $changes = [];
        foreach ($patch as $key => $val) {
            if (in_array($key, $mutable, true)) {
                $changes[$key] = $val;
            }
        }
        $changes['updated_at'] = self::isoNow();
        $result = $this->store()->updateById(self::FW_TABLE, (string) $existing['id'], $changes);

        return is_array($result['data'] ?? null) ? self::normalizeFirmware($result['data']) : null;
    }

    /** @return array<string,mixed>|null */
    public function publishFirmwareForOwner(string $userId, string $id): ?array
    {
        $existing = $this->getFirmwareForOwner($userId, $id);
        if ($existing === null) {
            return null;
        }
        $now = self::isoNow();
        $result = $this->store()->updateById(self::FW_TABLE, (string) $existing['id'], [
            'status' => 'published',
            'released_at' => $now,
            'updated_at' => $now,
        ]);

        return is_array($result['data'] ?? null) ? self::normalizeFirmware($result['data']) : null;
    }

    /**
     * @param  array{firmware_id:string,device_ids?:list<string>,fleet_id?:?string,strategy?:string}  $input
     * @return array{ok:true,rollout:array<string,mixed>,targets:list<string>}|array{ok:false,reason:'not_found'|'not_published'|'no_targets'}
     */
    public function createRolloutForOwner(string $userId, array $input): array
    {
        if (! self::isUuid($input['firmware_id'])) {
            return ['ok' => false, 'reason' => 'not_found'];
        }
        $firmwareId = strtolower($input['firmware_id']);
        $rawFleetId = $input['fleet_id'] ?? null;
        $fleetId = is_string($rawFleetId) && $rawFleetId !== '' && (self::isUuid($rawFleetId) || ! $this->database->hasPool())
            ? strtolower($rawFleetId)
            : null;

        $work = function () use ($userId, $firmwareId, $fleetId, $input): array {
            $firmware = $this->getFirmwareForOwner($userId, $firmwareId);
            if ($firmware === null) {
                return ['ok' => false, 'reason' => 'not_found'];
            }
            if (($firmware['status'] ?? null) !== 'published') {
                return ['ok' => false, 'reason' => 'not_published'];
            }

            $ownedList = $this->ownerDeviceIds($userId);
            $ownedSet = array_fill_keys($ownedList, true);
            $fleetDevices = $fleetId !== null ? $this->fleetDeviceIds($userId, $fleetId) : [];

            $candidates = [];
            foreach ($input['device_ids'] ?? [] as $devId) {
                $candidates[] = strtolower($devId);
            }
            foreach ($fleetDevices as $devId) {
                $candidates[] = $devId;
            }

            $targets = [];
            $seen = [];
            foreach ($candidates as $candidate) {
                if (isset($ownedSet[$candidate]) && ! isset($seen[$candidate])) {
                    $seen[$candidate] = true;
                    $targets[] = $candidate;
                }
            }
            if ($targets === []) {
                return ['ok' => false, 'reason' => 'no_targets'];
            }

            $now = self::isoNow();
            $created = $this->store()->create(self::ROLLOUT_TABLE, [
                'owner_id' => $userId,
                'firmware_id' => $firmwareId,
                'fleet_id' => $fleetId,
                'device_ids' => json_encode($targets, JSON_THROW_ON_ERROR),
                'strategy' => $input['strategy'] ?? 'immediate',
                'status' => 'active',
                'target_count' => count($targets),
                'completed_count' => 0,
                'failed_count' => 0,
                'progress_percent' => 0,
                'created_at' => $now,
                'updated_at' => $now,
            ]);
            if (! is_array($created['data'] ?? null)) {
                throw new RuntimeException('Firmware rollout was not created');
            }
            $rollout = self::normalizeRollout($created['data']);
            $queued = [];
            foreach ($targets as $deviceId) {
                $task = $this->store()->create(self::TASK_TABLE, [
                    'rollout_id' => $rollout['id'],
                    'firmware_id' => $firmwareId,
                    'device_id' => $deviceId,
                    'status' => 'pending',
                    'error_message' => null,
                    'completed_at' => null,
                    'created_at' => $now,
                    'updated_at' => $now,
                ]);
                if (! is_array($task['data'] ?? null)) {
                    throw new RuntimeException('Firmware task was not created');
                }
                $command = $this->store()->create(self::COMMAND_TABLE, [
                    'device_id' => $deviceId,
                    'command_type' => 'firmware_update',
                    'payload' => json_encode([
                        'firmware_id' => $firmwareId,
                        'version' => $firmware['version'],
                        'download_url' => $firmware['download_url'],
                        'checksum' => $firmware['checksum'],
                        'rollout_id' => $rollout['id'],
                    ], JSON_THROW_ON_ERROR),
                    'priority' => 'high',
                    'status' => 'pending',
                    'result' => null,
                    'error_message' => null,
                    'acknowledged_at' => null,
                    'completed_at' => null,
                    'created_at' => $now,
                    'updated_at' => $now,
                ]);
                if (! is_array($command['data'] ?? null)) {
                    throw new RuntimeException('Firmware command was not created');
                }
                $queued[] = ['deviceId' => $deviceId, 'command' => $command['data']];
            }

            return ['ok' => true, 'firmware' => $firmware, 'rollout' => $rollout, 'targets' => $targets, 'queued' => $queued];
        };

        /** @var array{ok:true,firmware:array<string,mixed>,rollout:array<string,mixed>,targets:list<string>,queued:list<array{deviceId:string,command:array<string,mixed>}>}|array{ok:false,reason:'not_found'|'not_published'|'no_targets'} $selected */
        $selected = $this->database->hasPool()
            ? $this->database->getPool()->transaction($work)
            : $work();

        if (! $selected['ok']) {
            return $selected;
        }

        if ($this->bonds->isBonded('realtime')) {
            $realtime = $this->bonds->get('realtime');
            if (is_object($realtime) && method_exists($realtime, 'broadcast')) {
                foreach ($selected['queued'] as $item) {
                    try {
                        $realtime->broadcast('firmware:'.$item['deviceId'], 'rollout', [
                            'firmware' => $selected['firmware'],
                            'rollout_id' => $selected['rollout']['id'],
                        ]);
                        $realtime->broadcast('commands:'.$item['deviceId'], 'command', [
                            'command' => $item['command'],
                        ]);
                    } catch (Throwable) {
                        // Best-effort realtime notification.
                    }
                }
            }
        }

        return ['ok' => true, 'rollout' => $selected['rollout'], 'targets' => $selected['targets']];
    }

    /**
     * @param  array{firmware_id?:string,status?:string,page?:int,limit?:int}  $filters
     * @return list<array<string,mixed>>
     */
    public function listRolloutsForOwner(string $userId, array $filters = []): array
    {
        $where = [['field' => 'owner_id', 'operator' => '=', 'value' => $userId]];
        if (isset($filters['firmware_id']) && $filters['firmware_id'] !== '') {
            if (! self::isUuid($filters['firmware_id'])) {
                return [];
            }
            $where[] = ['field' => 'firmware_id', 'operator' => '=', 'value' => strtolower($filters['firmware_id'])];
        }
        if (isset($filters['status']) && $filters['status'] !== '') {
            $where[] = ['field' => 'status', 'operator' => '=', 'value' => $filters['status']];
        }
        $limit = $filters['limit'] ?? 50;
        $page = $filters['page'] ?? 1;

        $rows = $this->store()->findMany(self::ROLLOUT_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'created_at', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => ($page - 1) * $limit,
        ]);

        return array_map(self::normalizeRollout(...), $rows);
    }

    /**
     * @param  array{rolloutId:string,deviceId:string,ownerId:string,status:string,errorMessage?:?string}  $opts
     * @return array{ok:true}|array{ok:false,reason:'task_not_found'}
     */
    public function recordRolloutDeviceStatus(array $opts): array
    {
        $missing = ['ok' => false, 'reason' => 'task_not_found'];
        if (! self::isUuid($opts['rolloutId']) || ! self::isUuid($opts['deviceId'])) {
            return $missing;
        }
        $rolloutId = strtolower($opts['rolloutId']);
        $deviceId = strtolower($opts['deviceId']);
        $ownerId = $opts['ownerId'];
        $statusInput = $opts['status'];
        $errorMessage = $opts['errorMessage'] ?? null;

        $work = function () use ($rolloutId, $deviceId, $ownerId, $statusInput, $errorMessage, $missing): array {
            $rollout = $this->store()->findById(self::ROLLOUT_TABLE, $rolloutId);
            if ($rollout === null || ($rollout['owner_id'] ?? null) !== $ownerId) {
                return $missing;
            }
            $device = $this->store()->findById(self::DEVICE_TABLE, $deviceId);
            if ($device === null || ($device['owner_id'] ?? null) !== $ownerId) {
                return $missing;
            }

            $tasks = $this->store()->findMany(self::TASK_TABLE, [
                'where' => [
                    ['field' => 'rollout_id', 'operator' => '=', 'value' => $rolloutId],
                    ['field' => 'device_id', 'operator' => '=', 'value' => $deviceId],
                ],
                'limit' => 1,
            ]);
            $task = $tasks[0] ?? null;
            if ($task === null) {
                return $missing;
            }

            $now = self::isoNow();
            $finished = $statusInput === 'completed' || $statusInput === 'failed';
            $existingCompletedAt = isset($task['completed_at']) && $task['completed_at'] !== '' ? $task['completed_at'] : null;

            $this->store()->updateById(self::TASK_TABLE, (string) $task['id'], [
                'status' => $statusInput,
                'error_message' => $errorMessage,
                'completed_at' => $finished ? ($existingCompletedAt ?? $now) : null,
                'updated_at' => $now,
            ]);

            $completed = $this->store()->count(self::TASK_TABLE, [
                ['field' => 'rollout_id', 'operator' => '=', 'value' => $rolloutId],
                ['field' => 'status', 'operator' => '=', 'value' => 'completed'],
            ]);
            $failed = $this->store()->count(self::TASK_TABLE, [
                ['field' => 'rollout_id', 'operator' => '=', 'value' => $rolloutId],
                ['field' => 'status', 'operator' => '=', 'value' => 'failed'],
            ]);

            $target = (int) ($rollout['target_count'] ?? 0);
            $done = $completed + $failed;
            if (($rollout['status'] ?? null) === 'canceled') {
                $nextStatus = 'canceled';
            } elseif ($done >= $target) {
                $nextStatus = $failed > 0 ? 'failed' : 'completed';
            } else {
                $nextStatus = 'active';
            }

            $progress = $target > 0 ? min(100, (int) round(($done * 100) / $target)) : 100;
            $this->store()->updateById(self::ROLLOUT_TABLE, $rolloutId, [
                'completed_count' => $completed,
                'failed_count' => $failed,
                'progress_percent' => $progress,
                'status' => $nextStatus,
                'updated_at' => $now,
            ]);

            if ($statusInput === 'completed') {
                $firmware = $this->getFirmwareForOwner($ownerId, (string) ($task['firmware_id'] ?? ''));
                if ($firmware !== null) {
                    $this->store()->updateMany(
                        self::DEVICE_TABLE,
                        [
                            ['field' => 'id', 'operator' => '=', 'value' => $deviceId],
                            ['field' => 'owner_id', 'operator' => '=', 'value' => $ownerId],
                        ],
                        ['firmware_version' => $firmware['version'], 'updated_at' => $now],
                    );
                }
            }

            return ['ok' => true];
        };

        /** @var array{ok:true}|array{ok:false,reason:'task_not_found'} $res */
        $res = $this->database->hasPool()
            ? $this->database->getPool()->transaction($work)
            : $work();

        return $res;
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array{deviceId:string,ownerId:string}|null  $deviceAuth
     * @return array{status:int,body:mixed,headers:array<string,string>}
     */
    public function dispatch(
        string $method,
        string $path,
        array $body = [],
        array $query = [],
        ?string $userId = null,
        ?array $deviceAuth = null,
    ): array {
        $upper = strtoupper($method);
        $cleanPath = '/'.trim($path, '/');
        if ($cleanPath === '/firmware') {
            $cleanPath = '/';
        } elseif (str_starts_with($cleanPath, '/firmware/')) {
            $cleanPath = substr($cleanPath, strlen('/firmware'));
        }

        // POST /rollouts/:rolloutId/devices/:deviceId/status
        if ($upper === 'POST' && preg_match('#^/rollouts/([^/]+)/devices/([^/]+)/status$#', $cleanPath, $m) === 1) {
            $headers = ['Cache-Control' => 'no-store'];
            if ($deviceAuth === null) {
                return [
                    'status' => 401,
                    'body' => ['error' => $this->i18n->t('devices.invalidToken', null, ['defaultValue' => 'Invalid device token.'])],
                    'headers' => $headers,
                ];
            }
            $v = self::validateDeviceStatus($body);
            if ($v['errors'] !== []) {
                return ['status' => 400, 'body' => ['error' => 'Validation failed', 'errors' => $v['errors']], 'headers' => $headers];
            }
            $rolloutId = rawurldecode($m[1]);
            $deviceId = rawurldecode($m[2]);
            if ($deviceId !== $deviceAuth['deviceId']) {
                return [
                    'status' => 403,
                    'body' => ['error' => $this->i18n->t('devices.tokenMismatch', null, ['defaultValue' => 'Token does not match device.'])],
                    'headers' => $headers,
                ];
            }
            $result = $this->recordRolloutDeviceStatus([
                'rolloutId' => $rolloutId,
                'deviceId' => $deviceId,
                'ownerId' => $deviceAuth['ownerId'],
                'status' => $v['data']['status'],
                'errorMessage' => $v['data']['error_message'] ?? null,
            ]);
            if (! $result['ok']) {
                return [
                    'status' => 404,
                    'body' => ['error' => $this->i18n->t('firmware.taskNotFound', null, ['defaultValue' => 'Firmware update task not found.'])],
                    'headers' => $headers,
                ];
            }

            return ['status' => 200, 'body' => ['ok' => true], 'headers' => $headers];
        }

        // GET /rollouts/list
        if ($upper === 'GET' && $cleanPath === '/rollouts/list') {
            $qv = self::validateListRolloutsQuery($query);
            if ($qv['errors'] !== []) {
                return self::validationError($qv['errors']);
            }
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }

            return ['status' => 200, 'body' => $this->listRolloutsForOwner($userId, $qv['data']), 'headers' => []];
        }

        // POST /rollouts
        if ($upper === 'POST' && $cleanPath === '/rollouts') {
            $v = self::validateCreateRollout($body);
            if ($v['errors'] !== []) {
                return self::validationError($v['errors']);
            }
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            $result = $this->createRolloutForOwner($userId, $v['data']);
            if (! $result['ok']) {
                if ($result['reason'] === 'not_found') {
                    return $this->firmwareNotFound();
                }
                if ($result['reason'] === 'not_published') {
                    return [
                        'status' => 400,
                        'body' => ['error' => $this->i18n->t('firmware.notPublished', null, ['defaultValue' => 'Firmware must be published before rollout.'])],
                        'headers' => [],
                    ];
                }

                return [
                    'status' => 400,
                    'body' => ['error' => $this->i18n->t('firmware.rolloutTargetsRequired', null, ['defaultValue' => 'At least one owned device id or a fleet with members is required.'])],
                    'headers' => [],
                ];
            }

            return ['status' => 201, 'body' => $result['rollout'], 'headers' => []];
        }

        // POST /:id/publish
        if ($upper === 'POST' && preg_match('#^/([^/]+)/publish$#', $cleanPath, $m) === 1) {
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            $published = $this->publishFirmwareForOwner($userId, rawurldecode($m[1]));

            return $published !== null ? ['status' => 200, 'body' => $published, 'headers' => []] : $this->firmwareNotFound();
        }

        // GET / and POST /
        if ($cleanPath === '/') {
            if ($upper === 'GET') {
                $qv = self::validateListFirmwareQuery($query);
                if ($qv['errors'] !== []) {
                    return self::validationError($qv['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }

                return ['status' => 200, 'body' => $this->listFirmwareForOwner($userId, $qv['data']), 'headers' => []];
            }
            if ($upper === 'POST') {
                $v = self::validateCreateFirmware($body);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $created = $this->createFirmwareForOwner($userId, $v['data']);
                if ($created === null) {
                    return ['status' => 500, 'body' => ['error' => $this->i18n->t('errors.internalServer', null, ['defaultValue' => 'Internal server error'])], 'headers' => []];
                }

                return ['status' => 201, 'body' => $created, 'headers' => []];
            }
        }

        // GET /:id and PUT /:id
        if (preg_match('#^/([^/]+)$#', $cleanPath, $m) === 1) {
            $id = rawurldecode($m[1]);
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $row = $this->getFirmwareForOwner($userId, $id);

                return $row !== null ? ['status' => 200, 'body' => $row, 'headers' => []] : $this->firmwareNotFound();
            }
            if ($upper === 'PUT') {
                $v = self::validateUpdateFirmware($body);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $updated = $this->updateFirmwareForOwner($userId, $id, $v['data']);

                return $updated !== null ? ['status' => 200, 'body' => $updated, 'headers' => []] : $this->firmwareNotFound();
            }
        }

        return ['status' => 404, 'body' => ['error' => 'Not found.'], 'headers' => []];
    }

    public function handle(Request $request): Response
    {
        $body = [];
        $content = $request->getContent();
        if ($content !== '') {
            $decoded = json_decode($content, true);
            if (is_array($decoded)) {
                $body = $decoded;
            }
        }
        $userId = $request->attributes->get('userId');
        $deviceAuth = null;
        if ($this->resolveDeviceAuth !== null) {
            $deviceAuth = ($this->resolveDeviceAuth)($request);
        } else {
            $attrAuth = $request->attributes->get('deviceAuth');
            if (is_array($attrAuth) && is_string($attrAuth['deviceId'] ?? null) && is_string($attrAuth['ownerId'] ?? null)) {
                $deviceAuth = ['deviceId' => $attrAuth['deviceId'], 'ownerId' => $attrAuth['ownerId']];
            }
        }

        $result = $this->dispatch(
            $request->method(),
            $request->getPathInfo(),
            $body,
            $request->query->all(),
            is_string($userId) && $userId !== '' ? $userId : null,
            $deviceAuth,
        );

        $response = new JsonResponse($result['body'], $result['status']);
        foreach ($result['headers'] as $name => $value) {
            $response->headers->set($name, $value);
        }

        return $response;
    }

    /** @return list<string> */
    private function ownerDeviceIds(string $userId): array
    {
        $rows = $this->store()->findMany(self::DEVICE_TABLE, [
            'where' => [['field' => 'owner_id', 'operator' => '=', 'value' => $userId]],
            'limit' => 10000,
        ]);
        $ids = [];
        foreach ($rows as $row) {
            if (is_string($row['id'] ?? null)) {
                $ids[] = $row['id'];
            }
        }

        return $ids;
    }

    /** @return list<string> */
    private function fleetDeviceIds(string $userId, string $fleetId): array
    {
        $fleet = $this->store()->findById(self::FLEET_TABLE, $fleetId);
        if ($fleet === null || ($fleet['owner_id'] ?? null) !== $userId) {
            return [];
        }
        $memberships = $this->store()->findMany(self::FLEET_MEMBERSHIP_TABLE, [
            'where' => [['field' => 'fleet_id', 'operator' => '=', 'value' => $fleetId]],
            'limit' => 10000,
        ]);
        $ids = [];
        foreach ($memberships as $m) {
            if (is_string($m['device_id'] ?? null)) {
                $ids[] = $m['device_id'];
            }
        }

        return $ids;
    }

    /** @return array{status:int,body:array{error:string},headers:array<string,string>} */
    private function unauthorized(): array
    {
        return [
            'status' => 401,
            'body' => ['error' => $this->i18n->t('auth.unauthorized', null, ['defaultValue' => 'Unauthorized'])],
            'headers' => [],
        ];
    }

    /** @return array{status:int,body:array{error:string},headers:array<string,string>} */
    private function firmwareNotFound(): array
    {
        return [
            'status' => 404,
            'body' => ['error' => $this->i18n->t('firmware.notFound', null, ['defaultValue' => 'Firmware version not found.'])],
            'headers' => [],
        ];
    }

    /**
     * @param  list<array{field:string,message:string,code:string}>  $errors
     * @return array{status:int,body:array{error:string,errors:list<array{field:string,message:string,code:string}>},headers:array<string,string>}
     */
    private static function validationError(array $errors): array
    {
        return [
            'status' => 400,
            'body' => ['error' => 'Validation failed', 'errors' => $errors],
            'headers' => [],
        ];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array{version:string,device_type:string,release_notes?:string,download_url?:?string,checksum?:?string,file_size?:int},errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateCreateFirmware(array $body): array
    {
        $errors = [];
        $version = $body['version'] ?? null;
        $deviceType = $body['device_type'] ?? null;
        if (! is_string($version) || $version === '') {
            $errors[] = ['field' => 'version', 'message' => 'Required', 'code' => 'invalid_type'];
        }
        if (! is_string($deviceType) || $deviceType === '') {
            $errors[] = ['field' => 'device_type', 'message' => 'Required', 'code' => 'invalid_type'];
        }
        $data = [
            'version' => is_string($version) ? $version : '',
            'device_type' => is_string($deviceType) ? $deviceType : '',
        ];
        if (array_key_exists('release_notes', $body)) {
            if (! is_string($body['release_notes'])) {
                $errors[] = ['field' => 'release_notes', 'message' => 'Expected string', 'code' => 'invalid_type'];
            } else {
                $data['release_notes'] = $body['release_notes'];
            }
        }
        if (array_key_exists('download_url', $body)) {
            $url = $body['download_url'];
            if ($url !== null && (! is_string($url) || filter_var($url, FILTER_VALIDATE_URL) === false)) {
                $errors[] = ['field' => 'download_url', 'message' => 'Invalid URL', 'code' => 'invalid_format'];
            } else {
                $data['download_url'] = $url;
            }
        }
        if (array_key_exists('checksum', $body)) {
            if ($body['checksum'] !== null && ! is_string($body['checksum'])) {
                $errors[] = ['field' => 'checksum', 'message' => 'Expected string', 'code' => 'invalid_type'];
            } else {
                $data['checksum'] = $body['checksum'];
            }
        }
        if (array_key_exists('file_size', $body)) {
            $size = self::coerceInt($body['file_size']);
            if ($size === null || $size < 0) {
                $errors[] = ['field' => 'file_size', 'message' => 'Invalid file_size', 'code' => 'too_small'];
            } else {
                $data['file_size'] = $size;
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateUpdateFirmware(array $body): array
    {
        $errors = [];
        $data = [];
        if (array_key_exists('release_notes', $body)) {
            if (! is_string($body['release_notes'])) {
                $errors[] = ['field' => 'release_notes', 'message' => 'Expected string', 'code' => 'invalid_type'];
            } else {
                $data['release_notes'] = $body['release_notes'];
            }
        }
        if (array_key_exists('download_url', $body)) {
            $url = $body['download_url'];
            if ($url !== null && (! is_string($url) || filter_var($url, FILTER_VALIDATE_URL) === false)) {
                $errors[] = ['field' => 'download_url', 'message' => 'Invalid URL', 'code' => 'invalid_format'];
            } else {
                $data['download_url'] = $url;
            }
        }
        if (array_key_exists('checksum', $body)) {
            if ($body['checksum'] !== null && ! is_string($body['checksum'])) {
                $errors[] = ['field' => 'checksum', 'message' => 'Expected string', 'code' => 'invalid_type'];
            } else {
                $data['checksum'] = $body['checksum'];
            }
        }
        if (array_key_exists('file_size', $body)) {
            $size = self::coerceInt($body['file_size']);
            if ($size === null || $size < 0) {
                $errors[] = ['field' => 'file_size', 'message' => 'Invalid file_size', 'code' => 'too_small'];
            } else {
                $data['file_size'] = $size;
            }
        }
        if (array_key_exists('status', $body)) {
            if (! is_string($body['status']) || ! in_array($body['status'], self::FIRMWARE_STATUSES, true)) {
                $errors[] = ['field' => 'status', 'message' => 'Invalid status', 'code' => 'invalid_value'];
            } else {
                $data['status'] = $body['status'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{data:array{device_type?:string,status?:string,page:int,limit:int},errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateListFirmwareQuery(array $query): array
    {
        $errors = [];
        $data = ['page' => 1, 'limit' => 50];
        if (isset($query['device_type'])) {
            if (! is_string($query['device_type'])) {
                $errors[] = ['field' => 'device_type', 'message' => 'Expected string', 'code' => 'invalid_type'];
            } else {
                $data['device_type'] = $query['device_type'];
            }
        }
        if (isset($query['status'])) {
            if (! is_string($query['status']) || ! in_array($query['status'], self::FIRMWARE_STATUSES, true)) {
                $errors[] = ['field' => 'status', 'message' => 'Invalid status', 'code' => 'invalid_value'];
            } else {
                $data['status'] = $query['status'];
            }
        }
        if (array_key_exists('page', $query)) {
            $page = self::coerceInt($query['page']);
            if ($page === null || $page < 1) {
                $errors[] = ['field' => 'page', 'message' => 'Invalid page', 'code' => 'too_small'];
            } else {
                $data['page'] = $page;
            }
        }
        if (array_key_exists('limit', $query)) {
            $limit = self::coerceInt($query['limit']);
            if ($limit === null || $limit < 1 || $limit > 500) {
                $errors[] = ['field' => 'limit', 'message' => 'Invalid limit', 'code' => 'invalid_value'];
            } else {
                $data['limit'] = $limit;
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array{firmware_id:string,device_ids?:list<string>,fleet_id?:?string,strategy?:string},errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateCreateRollout(array $body): array
    {
        $errors = [];
        $firmwareId = $body['firmware_id'] ?? null;
        if (! is_string($firmwareId) || $firmwareId === '') {
            $errors[] = ['field' => 'firmware_id', 'message' => 'Required', 'code' => 'invalid_type'];
        }
        $data = ['firmware_id' => is_string($firmwareId) ? $firmwareId : ''];
        if (array_key_exists('device_ids', $body)) {
            if (! is_array($body['device_ids']) || ! array_is_list($body['device_ids'])) {
                $errors[] = ['field' => 'device_ids', 'message' => 'Expected array of strings', 'code' => 'invalid_type'];
            } else {
                $ids = [];
                foreach ($body['device_ids'] as $i => $item) {
                    if (! is_string($item)) {
                        $errors[] = ['field' => "device_ids.{$i}", 'message' => 'Expected string', 'code' => 'invalid_type'];
                    } else {
                        $ids[] = $item;
                    }
                }
                $data['device_ids'] = $ids;
            }
        }
        if (array_key_exists('fleet_id', $body)) {
            if ($body['fleet_id'] !== null && ! is_string($body['fleet_id'])) {
                $errors[] = ['field' => 'fleet_id', 'message' => 'Expected string', 'code' => 'invalid_type'];
            } else {
                $data['fleet_id'] = $body['fleet_id'];
            }
        }
        if (array_key_exists('strategy', $body)) {
            if (! is_string($body['strategy']) || ! in_array($body['strategy'], self::ROLLOUT_STRATEGIES, true)) {
                $errors[] = ['field' => 'strategy', 'message' => 'Invalid strategy', 'code' => 'invalid_value'];
            } else {
                $data['strategy'] = $body['strategy'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{data:array{firmware_id?:string,status?:string,page:int,limit:int},errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateListRolloutsQuery(array $query): array
    {
        $errors = [];
        $data = ['page' => 1, 'limit' => 50];
        if (isset($query['firmware_id'])) {
            if (! is_string($query['firmware_id'])) {
                $errors[] = ['field' => 'firmware_id', 'message' => 'Expected string', 'code' => 'invalid_type'];
            } else {
                $data['firmware_id'] = $query['firmware_id'];
            }
        }
        if (isset($query['status'])) {
            if (! is_string($query['status']) || ! in_array($query['status'], self::ROLLOUT_STATUSES, true)) {
                $errors[] = ['field' => 'status', 'message' => 'Invalid status', 'code' => 'invalid_value'];
            } else {
                $data['status'] = $query['status'];
            }
        }
        if (array_key_exists('page', $query)) {
            $page = self::coerceInt($query['page']);
            if ($page === null || $page < 1) {
                $errors[] = ['field' => 'page', 'message' => 'Invalid page', 'code' => 'too_small'];
            } else {
                $data['page'] = $page;
            }
        }
        if (array_key_exists('limit', $query)) {
            $limit = self::coerceInt($query['limit']);
            if ($limit === null || $limit < 1 || $limit > 500) {
                $errors[] = ['field' => 'limit', 'message' => 'Invalid limit', 'code' => 'invalid_value'];
            } else {
                $data['limit'] = $limit;
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array{status:string,error_message?:?string},errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateDeviceStatus(array $body): array
    {
        $errors = [];
        $status = $body['status'] ?? null;
        if (! is_string($status) || ! in_array($status, self::TASK_STATUSES, true)) {
            $errors[] = ['field' => 'status', 'message' => 'Invalid status', 'code' => 'invalid_value'];
        }
        $data = ['status' => is_string($status) ? $status : ''];
        if (array_key_exists('error_message', $body)) {
            if ($body['error_message'] !== null && ! is_string($body['error_message'])) {
                $errors[] = ['field' => 'error_message', 'message' => 'Expected string', 'code' => 'invalid_type'];
            } else {
                $data['error_message'] = $body['error_message'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeFirmware(array $row): array
    {
        return [
            'id' => (string) ($row['id'] ?? ''),
            'owner_id' => (string) ($row['owner_id'] ?? ''),
            'version' => (string) ($row['version'] ?? ''),
            'device_type' => (string) ($row['device_type'] ?? ''),
            'release_notes' => (string) ($row['release_notes'] ?? ''),
            'download_url' => isset($row['download_url']) ? (string) $row['download_url'] : null,
            'checksum' => isset($row['checksum']) ? (string) $row['checksum'] : null,
            'file_size' => (int) ($row['file_size'] ?? 0),
            'status' => (string) ($row['status'] ?? 'draft'),
            'released_at' => isset($row['released_at']) ? (string) $row['released_at'] : null,
            'created_at' => (string) ($row['created_at'] ?? ''),
            'updated_at' => (string) ($row['updated_at'] ?? ''),
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeRollout(array $row): array
    {
        $devices = $row['device_ids'] ?? [];
        if (is_string($devices)) {
            $decoded = json_decode($devices, true);
            $devices = is_array($decoded) ? $decoded : [];
        }
        $deviceList = [];
        if (is_array($devices)) {
            foreach ($devices as $item) {
                if (is_scalar($item)) {
                    $deviceList[] = (string) $item;
                }
            }
        }

        return [
            'id' => (string) ($row['id'] ?? ''),
            'owner_id' => (string) ($row['owner_id'] ?? ''),
            'firmware_id' => (string) ($row['firmware_id'] ?? ''),
            'fleet_id' => isset($row['fleet_id']) ? (string) $row['fleet_id'] : null,
            'device_ids' => $deviceList,
            'strategy' => (string) ($row['strategy'] ?? 'immediate'),
            'status' => (string) ($row['status'] ?? 'active'),
            'target_count' => (int) ($row['target_count'] ?? 0),
            'completed_count' => (int) ($row['completed_count'] ?? 0),
            'failed_count' => (int) ($row['failed_count'] ?? 0),
            'progress_percent' => (int) ($row['progress_percent'] ?? 0),
            'created_at' => (string) ($row['created_at'] ?? ''),
            'updated_at' => (string) ($row['updated_at'] ?? ''),
        ];
    }

    private static function coerceInt(mixed $value): ?int
    {
        if (is_int($value)) {
            return $value;
        }
        if (is_string($value) && preg_match('/^\s*-?\d+\s*$/', $value) === 1) {
            return (int) trim($value);
        }

        return null;
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
