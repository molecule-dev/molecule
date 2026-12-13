<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Throwable;

/**
 * Room-type resource modeling categories of bookable units within a property
 * with capacity, rate baselines, amenities, photos, and fail-closed admin gates
 * (`@molecule/api-resource-room-type`).
 */
final class RoomTypeResource
{
    public const string PERMISSION_ACTION = 'manage';

    public const string PERMISSION_RESOURCE = 'roomType';

    public const string ADMIN_PERMISSION = 'roomType:manage';

    private Database $database;

    private I18n $i18n;

    public function __construct(private readonly Bonds $bonds, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    /** @return list<string> */
    public static function schemaSql(string $driver = 'sqlite'): array
    {
        $now = $driver === 'pgsql' ? 'now()' : "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
        $uuid = $driver === 'pgsql' ? 'UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL' : 'TEXT PRIMARY KEY NOT NULL';
        $json = $driver === 'pgsql' ? 'JSONB' : 'TEXT';
        $ts = $driver === 'pgsql' ? 'TIMESTAMPTZ' : 'TEXT';
        $boolDefault = $driver === 'pgsql' ? 'BOOLEAN NOT NULL DEFAULT TRUE' : 'INTEGER NOT NULL DEFAULT 1';

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "room_types" (
              "id" {$uuid},
              "propertyId" TEXT NOT NULL,
              "name" TEXT NOT NULL,
              "description" TEXT,
              "capacity" INTEGER NOT NULL CHECK ("capacity" >= 1),
              "baseRateCents" INTEGER NOT NULL CHECK ("baseRateCents" >= 0),
              "currency" TEXT NOT NULL,
              "amenities" {$json},
              "photos" {$json},
              "totalUnits" INTEGER NOT NULL DEFAULT 0 CHECK ("totalUnits" >= 0),
              "active" {$boolDefault},
              "metadata" {$json},
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_room_types_propertyId" ON "room_types" ("propertyId")',
            'CREATE INDEX IF NOT EXISTS "idx_room_types_active" ON "room_types" ("active")',
            'CREATE INDEX IF NOT EXISTS "idx_room_types_capacity" ON "room_types" ("capacity")',
        ];
    }

    public function createTables(?string $driver = null): void
    {
        $pool = $this->database->getPool();
        $resolved = $driver ?? $pool->getDriverName();
        foreach (self::schemaSql($resolved) as $sql) {
            $pool->statement($sql);
        }
    }

    /** @param array<string,mixed>|null $session */
    public function isRoomTypeAdmin(?array $session): bool
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return false;
        }
        if (self::sessionClaimIsAdmin($session)) {
            return true;
        }

        $permissions = $this->bonds->get('permissions');
        if (is_object($permissions) && is_callable([$permissions, 'can'])) {
            try {
                $can = [$permissions, 'can'];

                return $can("user:{$userId}", self::PERMISSION_ACTION, self::PERMISSION_RESOURCE) === true;
            } catch (Throwable $error) {
                $this->bonds->getLogger()->debug('Room-type permissions check unavailable; denying access (fail-closed)', [
                    'error' => $error,
                    'userId' => $userId,
                ]);
            }
        }

        return false;
    }

    /** @param array<string,mixed> $input */
    public static function validateCreateInput(array $input): ?string
    {
        if (
            ! is_string($input['propertyId'] ?? null) || $input['propertyId'] === ''
            || ! is_string($input['name'] ?? null) || $input['name'] === ''
            || ! is_string($input['currency'] ?? null) || $input['currency'] === ''
        ) {
            return 'roomType.error.fieldsRequired';
        }
        if (! is_int($input['capacity'] ?? null) || $input['capacity'] < 1) {
            return 'roomType.error.invalidCapacity';
        }
        if (! is_int($input['baseRateCents'] ?? null) || $input['baseRateCents'] < 0) {
            return 'roomType.error.invalidRate';
        }
        if (! is_int($input['totalUnits'] ?? null) || $input['totalUnits'] < 0) {
            return 'roomType.error.invalidTotalUnits';
        }

        return null;
    }

    /** @return list<string> */
    public static function parseStringArray(mixed $raw): array
    {
        if ($raw === null || $raw === '') {
            return [];
        }
        $parsed = $raw;
        if (is_string($raw)) {
            try {
                $parsed = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
            } catch (Throwable) {
                return [];
            }
        }
        if (! is_array($parsed) || ! array_is_list($parsed)) {
            return [];
        }

        return array_values(array_filter($parsed, is_string(...)));
    }

    /** @return array<string,mixed>|null */
    public static function parseMetadata(mixed $raw): ?array
    {
        if ($raw === null || $raw === '') {
            return null;
        }
        $parsed = $raw;
        if (is_string($raw)) {
            try {
                $parsed = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
            } catch (Throwable) {
                return null;
            }
        }

        return is_array($parsed) && ! array_is_list($parsed) ? $parsed : null;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toRoomType(array $row): array
    {
        $result = [
            'id' => (string) $row['id'],
            'propertyId' => (string) $row['propertyId'],
            'name' => (string) $row['name'],
            'capacity' => (int) $row['capacity'],
            'baseRateCents' => (int) $row['baseRateCents'],
            'currency' => (string) $row['currency'],
            'amenities' => self::parseStringArray($row['amenities'] ?? null),
            'photos' => self::parseStringArray($row['photos'] ?? null),
            'totalUnits' => (int) $row['totalUnits'],
            'active' => (bool) $row['active'],
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
        ];
        if (isset($row['description']) && is_string($row['description']) && $row['description'] !== '') {
            $result['description'] = $row['description'];
        }
        $metadata = self::parseMetadata($row['metadata'] ?? null);
        if ($metadata !== null) {
            $result['metadata'] = $metadata;
        }

        return $result;
    }

    /**
     * Dispatch an HTTP request against the room-type routes.
     *
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function handle(
        string $method,
        string $path,
        array $body = [],
        array $query = [],
        ?array $session = null,
    ): array {
        $upper = strtoupper($method);
        $cleanPath = '/'.trim($path, '/');

        if ($cleanPath === '/room-types' && $upper === 'POST') {
            return $this->create($body, $session);
        }
        if ($cleanPath === '/room-types' && $upper === 'GET') {
            return $this->list($query);
        }
        if (preg_match('#^/room-types/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->read($m[1]),
                'PATCH' => $this->update($m[1], $body, $session),
                'DELETE' => $this->del($m[1], $session),
                default => $this->error(404, 'roomType.error.notFound', 'Room type not found'),
            };
        }

        return $this->error(404, 'roomType.error.notFound', 'Room type not found');
    }

    /**
     * @param  array<string,mixed>  $input
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function create(array $input, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'roomType.error.unauthorized', 'Unauthorized');
        }
        if (! $this->isRoomTypeAdmin($session)) {
            return $this->error(403, 'roomType.error.forbidden', 'Admin access required to manage room types');
        }

        $errorKey = self::validateCreateInput($input);
        if ($errorKey !== null) {
            return $this->error(400, $errorKey, 'Invalid room-type payload');
        }

        try {
            $isPgsql = $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';
            $activeVal = array_key_exists('active', $input) ? (bool) $input['active'] : true;
            $result = $this->database->getStore()->create('room_types', [
                'propertyId' => (string) $input['propertyId'],
                'name' => (string) $input['name'],
                'description' => isset($input['description']) && is_string($input['description']) ? $input['description'] : null,
                'capacity' => (int) $input['capacity'],
                'baseRateCents' => (int) $input['baseRateCents'],
                'currency' => (string) $input['currency'],
                'amenities' => json_encode(isset($input['amenities']) && is_array($input['amenities']) ? array_values($input['amenities']) : [], JSON_THROW_ON_ERROR),
                'photos' => json_encode(isset($input['photos']) && is_array($input['photos']) ? array_values($input['photos']) : [], JSON_THROW_ON_ERROR),
                'totalUnits' => (int) $input['totalUnits'],
                'active' => $isPgsql ? $activeVal : ($activeVal ? 1 : 0),
                'metadata' => isset($input['metadata']) && is_array($input['metadata'])
                    ? json_encode($input['metadata'], JSON_THROW_ON_ERROR)
                    : null,
            ]);
            /** @var array<string,mixed> $row */
            $row = $result['data'];
            $this->bonds->getLogger()->debug('Room type created', ['roomTypeId' => $row['id'], 'userId' => $userId]);

            return ['status' => 201, 'body' => self::toRoomType($row)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create room type', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'roomType.error.createFailed', 'Failed to create room type');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:array<string,mixed>}
     */
    public function list(array $query = []): array
    {
        $rawPage = isset($query['page']) && is_scalar($query['page']) ? (int) $query['page'] : 0;
        $page = max(1, $rawPage !== 0 ? $rawPage : 1);
        $rawLimit = isset($query['limit']) && is_scalar($query['limit']) ? (int) $query['limit'] : 0;
        $limit = min(100, max(1, $rawLimit !== 0 ? $rawLimit : 20));

        try {
            $where = [];
            if (isset($query['propertyId']) && is_string($query['propertyId']) && $query['propertyId'] !== '') {
                $where[] = ['field' => 'propertyId', 'operator' => '=', 'value' => $query['propertyId']];
            }

            $activeOnly = array_key_exists('activeOnly', $query)
                && (is_string($query['activeOnly']) ? $query['activeOnly'] !== 'false' : $query['activeOnly'] === true);
            if ($activeOnly) {
                $isPgsql = $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';
                $where[] = ['field' => 'active', 'operator' => '=', 'value' => $isPgsql ? true : 1];
            }

            if (isset($query['minCapacity']) && is_scalar($query['minCapacity']) && is_numeric((string) $query['minCapacity'])) {
                $where[] = ['field' => 'capacity', 'operator' => '>=', 'value' => (int) $query['minCapacity']];
            }

            $store = $this->database->getStore();
            $total = $store->count('room_types', $where);
            $rows = $store->findMany('room_types', [
                'where' => $where,
                'orderBy' => [['field' => 'capacity', 'direction' => 'desc']],
                'limit' => $limit,
                'offset' => ($page - 1) * $limit,
            ]);

            return [
                'status' => 200,
                'body' => [
                    'data' => array_map(self::toRoomType(...), $rows),
                    'total' => $total,
                    'page' => $page,
                    'limit' => $limit,
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list room types', ['error' => $error]);

            return $this->error(500, 'roomType.error.listFailed', 'Failed to list room types');
        }
    }

    /** @return array{status:int,body:array<string,mixed>} */
    public function read(string $id): array
    {
        try {
            $row = $this->database->getStore()->findById('room_types', $id);
            if ($row === null) {
                return $this->error(404, 'roomType.error.notFound', 'Room type not found');
            }

            return ['status' => 200, 'body' => self::toRoomType($row)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read room type', ['roomTypeId' => $id, 'error' => $error]);

            return $this->error(500, 'roomType.error.readFailed', 'Failed to read room type');
        }
    }

    /**
     * @param  array<string,mixed>  $input
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    public function update(string $id, array $input, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'roomType.error.unauthorized', 'Unauthorized');
        }
        if (! $this->isRoomTypeAdmin($session)) {
            return $this->error(403, 'roomType.error.forbidden', 'Admin access required to manage room types');
        }

        if (isset($input['capacity']) && ((! is_int($input['capacity']) && ! is_float($input['capacity'])) || (is_float($input['capacity']) && ! is_finite($input['capacity'])) || $input['capacity'] < 1)) {
            return $this->error(400, 'roomType.error.invalidCapacity', 'capacity must be a positive number');
        }
        if (isset($input['baseRateCents']) && ((! is_int($input['baseRateCents']) && ! is_float($input['baseRateCents'])) || (is_float($input['baseRateCents']) && ! is_finite($input['baseRateCents'])) || $input['baseRateCents'] < 0)) {
            return $this->error(400, 'roomType.error.invalidRate', 'baseRateCents must be a non-negative number');
        }
        if (isset($input['totalUnits']) && ((! is_int($input['totalUnits']) && ! is_float($input['totalUnits'])) || (is_float($input['totalUnits']) && ! is_finite($input['totalUnits'])) || $input['totalUnits'] < 0)) {
            return $this->error(400, 'roomType.error.invalidTotalUnits', 'totalUnits must be a non-negative number');
        }

        try {
            $store = $this->database->getStore();
            $existing = $store->findById('room_types', $id);
            if ($existing === null) {
                return $this->error(404, 'roomType.error.notFound', 'Room type not found');
            }

            $isPgsql = $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';
            $patch = [];
            if (array_key_exists('name', $input)) {
                $patch['name'] = $input['name'];
            }
            if (array_key_exists('description', $input)) {
                $patch['description'] = $input['description'];
            }
            if (array_key_exists('capacity', $input)) {
                $patch['capacity'] = (int) $input['capacity'];
            }
            if (array_key_exists('baseRateCents', $input)) {
                $patch['baseRateCents'] = (int) $input['baseRateCents'];
            }
            if (array_key_exists('currency', $input)) {
                $patch['currency'] = $input['currency'];
            }
            if (array_key_exists('amenities', $input) && is_array($input['amenities'])) {
                $patch['amenities'] = json_encode(array_values($input['amenities']), JSON_THROW_ON_ERROR);
            }
            if (array_key_exists('photos', $input) && is_array($input['photos'])) {
                $patch['photos'] = json_encode(array_values($input['photos']), JSON_THROW_ON_ERROR);
            }
            if (array_key_exists('totalUnits', $input)) {
                $patch['totalUnits'] = (int) $input['totalUnits'];
            }
            if (array_key_exists('active', $input)) {
                $activeBool = (bool) $input['active'];
                $patch['active'] = $isPgsql ? $activeBool : ($activeBool ? 1 : 0);
            }
            if (array_key_exists('metadata', $input)) {
                $patch['metadata'] = is_array($input['metadata']) ? json_encode($input['metadata'], JSON_THROW_ON_ERROR) : null;
            }

            $result = $store->updateById('room_types', $id, $patch);
            /** @var array<string,mixed> $merged */
            $merged = is_array($result['data'] ?? null) ? $result['data'] : array_merge($existing, $patch);

            return ['status' => 200, 'body' => self::toRoomType($merged)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update room type', ['roomTypeId' => $id, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'roomType.error.updateFailed', 'Failed to update room type');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    public function del(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'roomType.error.unauthorized', 'Unauthorized');
        }
        if (! $this->isRoomTypeAdmin($session)) {
            return $this->error(403, 'roomType.error.forbidden', 'Admin access required to manage room types');
        }

        try {
            $result = $this->database->getStore()->deleteById('room_types', $id);
            if ($result['affected'] === 0) {
                return $this->error(404, 'roomType.error.notFound', 'Room type not found');
            }

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete room type', ['roomTypeId' => $id, 'userId' => $userId, 'error' => $error]);

            return $this->error(500, 'roomType.error.deleteFailed', 'Failed to delete room type');
        }
    }

    /** @param array<string,mixed>|null $session */
    private static function sessionClaimIsAdmin(?array $session): bool
    {
        if ($session === null) {
            return false;
        }
        if (($session['isAdmin'] ?? false) === true || ($session['role'] ?? null) === 'admin') {
            return true;
        }
        if (isset($session['roles']) && is_array($session['roles']) && in_array('admin', $session['roles'], true)) {
            return true;
        }
        if (isset($session['permissions']) && is_array($session['permissions'])) {
            return in_array('admin', $session['permissions'], true)
                || in_array(self::ADMIN_PERMISSION, $session['permissions'], true);
        }

        return false;
    }

    /** @param array<string,mixed>|null $session */
    private static function sessionUserId(?array $session): ?string
    {
        $id = $session['userId'] ?? null;

        return is_string($id) && $id !== '' ? $id : null;
    }

    /** @return array{status:int,body:array<string,mixed>} */
    private function error(int $status, string $errorKey, string $defaultValue): array
    {
        return [
            'status' => $status,
            'body' => [
                'error' => $this->i18n->t($errorKey, null, ['defaultValue' => $defaultValue]),
                'errorKey' => $errorKey,
            ],
        ];
    }
}
