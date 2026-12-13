<?php

declare(strict_types=1);

namespace Molecule\Resources;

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
 * Calendly-style event types, weekly availability rules, and slot generation (`@molecule/api-resource-event-type`).
 */
final readonly class EventTypeResource
{
    public const string EVENT_TYPES_TABLE = 'event_types';

    public const string RULES_TABLE = 'availability_rules';

    /** @var list<string> */
    public const array LOCATION_KINDS = ['video', 'phone', 'in_person', 'custom'];

    public const string SLUG_REGEX = '/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/';

    private Database $database;

    private I18n $i18n;

    public function __construct(private Bonds $bonds, ?I18n $i18n = null)
    {
        $this->database = new Database($bonds);
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    public static function schemaSql(): string
    {
        return <<<'SQL'
CREATE TABLE IF NOT EXISTS "event_types" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "slug" VARCHAR(80) NOT NULL UNIQUE,
  "description" TEXT,
  "duration_minutes" INTEGER NOT NULL DEFAULT 30 CHECK ("duration_minutes" BETWEEN 5 AND 480),
  "location_kind" VARCHAR(20) NOT NULL DEFAULT 'video' CHECK ("location_kind" IN ('video', 'phone', 'in_person', 'custom')),
  "location_value" TEXT,
  "buffer_before_minutes" INTEGER NOT NULL DEFAULT 0 CHECK ("buffer_before_minutes" BETWEEN 0 AND 240),
  "buffer_after_minutes" INTEGER NOT NULL DEFAULT 0 CHECK ("buffer_after_minutes" BETWEEN 0 AND 240),
  "min_notice_minutes" INTEGER NOT NULL DEFAULT 240 CHECK ("min_notice_minutes" BETWEEN 0 AND 10080),
  "max_per_day" INTEGER CHECK ("max_per_day" BETWEEN 1 AND 100),
  "requires_confirmation" INTEGER NOT NULL DEFAULT 0,
  "color" VARCHAR(40),
  "is_active" INTEGER NOT NULL DEFAULT 1,
  "position" INTEGER NOT NULL DEFAULT 0,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "event_types_owner_id_index" ON "event_types" ("owner_id");
CREATE INDEX IF NOT EXISTS "event_types_is_active_index" ON "event_types" ("is_active");

CREATE TABLE IF NOT EXISTS "availability_rules" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "user_id" TEXT NOT NULL,
  "day_of_week" INTEGER NOT NULL,
  "start_minute" INTEGER NOT NULL,
  "end_minute" INTEGER NOT NULL,
  "timezone" VARCHAR(80) NOT NULL DEFAULT 'UTC',
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ("day_of_week" >= 0 AND "day_of_week" <= 6),
  CHECK ("start_minute" >= 0 AND "start_minute" <= 1439),
  CHECK ("end_minute" > "start_minute" AND "end_minute" <= 1440)
);
CREATE INDEX IF NOT EXISTS "availability_rules_user_id_index" ON "availability_rules" ("user_id");
CREATE INDEX IF NOT EXISTS "availability_rules_day_of_week_index" ON "availability_rules" ("day_of_week");
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /**
     * @param  array{include_inactive?:bool}  $opts
     * @return list<array<string,mixed>>
     */
    public function listEventTypesForOwner(string $ownerId, array $opts = []): array
    {
        $where = [['field' => 'owner_id', 'operator' => '=', 'value' => $ownerId]];
        if (! ($opts['include_inactive'] ?? false)) {
            $where[] = ['field' => 'is_active', 'operator' => '=', 'value' => 1];
        }
        $rows = $this->store()->findMany(self::EVENT_TYPES_TABLE, [
            'where' => $where,
            'orderBy' => [
                ['field' => 'position', 'direction' => 'asc'],
                ['field' => 'created_at', 'direction' => 'asc'],
            ],
        ]);

        return array_map(self::normalizeEventType(...), $rows);
    }

    /** @return array<string,mixed>|null */
    public function getEventTypeBySlug(string $slug): ?array
    {
        $row = $this->store()->findOne(self::EVENT_TYPES_TABLE, [
            ['field' => 'slug', 'operator' => '=', 'value' => $slug],
            ['field' => 'is_active', 'operator' => '=', 'value' => 1],
        ]);

        return $row !== null ? self::normalizeEventType($row) : null;
    }

    /** @return array<string,mixed>|null */
    public function getEventTypeForOwner(string $eventTypeId, string $ownerId): ?array
    {
        $row = $this->store()->findById(self::EVENT_TYPES_TABLE, $eventTypeId);
        if ($row === null || ($row['owner_id'] ?? null) !== $ownerId) {
            return null;
        }

        return self::normalizeEventType($row);
    }

    /**
     * @param  array<string,mixed>  $data
     * @return array<string,mixed>
     */
    public function createEventTypeForOwner(string $ownerId, array $data): array
    {
        $now = self::isoNow();
        $locationValue = $data['location_value'] ?? null;
        if (is_array($locationValue) || is_object($locationValue)) {
            $locationValue = json_encode($locationValue, JSON_THROW_ON_ERROR);
        } elseif ($locationValue !== null && ! is_string($locationValue)) {
            $locationValue = json_encode($locationValue, JSON_THROW_ON_ERROR);
        }

        $result = $this->store()->create(self::EVENT_TYPES_TABLE, [
            'owner_id' => $ownerId,
            'name' => $data['name'],
            'slug' => $data['slug'],
            'description' => $data['description'] ?? null,
            'duration_minutes' => $data['duration_minutes'] ?? 30,
            'location_kind' => $data['location_kind'] ?? 'video',
            'location_value' => $locationValue,
            'buffer_before_minutes' => $data['buffer_before_minutes'] ?? 0,
            'buffer_after_minutes' => $data['buffer_after_minutes'] ?? 0,
            'min_notice_minutes' => $data['min_notice_minutes'] ?? 240,
            'max_per_day' => $data['max_per_day'] ?? null,
            'requires_confirmation' => ($data['requires_confirmation'] ?? false) ? 1 : 0,
            'color' => $data['color'] ?? null,
            'is_active' => ($data['is_active'] ?? true) ? 1 : 0,
            'position' => $data['position'] ?? 0,
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        if (! is_array($result['data'] ?? null)) {
            throw new RuntimeException('Failed to create event type');
        }

        return self::normalizeEventType($result['data']);
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateEventTypeForOwner(string $eventTypeId, string $ownerId, array $patch): ?array
    {
        $existing = $this->store()->findById(self::EVENT_TYPES_TABLE, $eventTypeId);
        if ($existing === null || ($existing['owner_id'] ?? null) !== $ownerId) {
            return null;
        }
        $updates = $patch;
        if (array_key_exists('requires_confirmation', $updates)) {
            $updates['requires_confirmation'] = $updates['requires_confirmation'] ? 1 : 0;
        }
        if (array_key_exists('is_active', $updates)) {
            $updates['is_active'] = $updates['is_active'] ? 1 : 0;
        }
        if (array_key_exists('location_value', $updates) && $updates['location_value'] !== null && ! is_string($updates['location_value'])) {
            $updates['location_value'] = json_encode($updates['location_value'], JSON_THROW_ON_ERROR);
        }
        $updates['updated_at'] = self::isoNow();
        $this->store()->updateById(self::EVENT_TYPES_TABLE, $eventTypeId, $updates);
        $updated = $this->store()->findById(self::EVENT_TYPES_TABLE, $eventTypeId);

        return $updated !== null ? self::normalizeEventType($updated) : null;
    }

    public function deleteEventTypeForOwner(string $eventTypeId, string $ownerId): bool
    {
        $row = $this->store()->findById(self::EVENT_TYPES_TABLE, $eventTypeId);
        if ($row === null || ($row['owner_id'] ?? null) !== $ownerId) {
            return false;
        }
        $this->store()->deleteById(self::EVENT_TYPES_TABLE, $eventTypeId);

        return true;
    }

    /** @return list<array<string,mixed>> */
    public function listAvailabilityRulesForUser(string $userId): array
    {
        $rows = $this->store()->findMany(self::RULES_TABLE, [
            'where' => [['field' => 'user_id', 'operator' => '=', 'value' => $userId]],
            'orderBy' => [
                ['field' => 'day_of_week', 'direction' => 'asc'],
                ['field' => 'start_minute', 'direction' => 'asc'],
            ],
        ]);

        return array_map(self::normalizeRule(...), $rows);
    }

    /**
     * @param  list<array{day_of_week:int,start_minute:int,end_minute:int,timezone:string}>  $rules
     * @return list<array<string,mixed>>
     */
    public function setAvailabilityRulesForUser(string $userId, array $rules): array
    {
        $replace = function () use ($userId, $rules): array {
            $existing = $this->listAvailabilityRulesForUser($userId);
            foreach ($existing as $r) {
                $this->store()->deleteById(self::RULES_TABLE, (string) $r['id']);
            }
            $now = self::isoNow();
            foreach ($rules as $rule) {
                $this->store()->create(self::RULES_TABLE, [
                    'user_id' => $userId,
                    'day_of_week' => $rule['day_of_week'],
                    'start_minute' => $rule['start_minute'],
                    'end_minute' => $rule['end_minute'],
                    'timezone' => $rule['timezone'],
                    'created_at' => $now,
                ]);
            }

            return $this->listAvailabilityRulesForUser($userId);
        };

        if ($this->database->hasPool()) {
            return $this->database->getPool()->transaction($replace);
        }

        return $replace();
    }

    /**
     * @param  array{date:string,durationMinutes:int,bufferBeforeMinutes?:int,bufferAfterMinutes?:int,rules:list<array<string,mixed>>}  $opts
     * @return list<array{start:string,end:string,available:bool}>
     */
    public static function generateSlots(array $opts): array
    {
        if (! self::isRealCalendarDate($opts['date'])) {
            return [];
        }
        $day = new DateTimeImmutable($opts['date'].'T00:00:00Z', new DateTimeZone('UTC'));
        $dayOfWeek = (int) $day->format('w');
        $durationMinutes = $opts['durationMinutes'];
        $totalSlotMinutes = $durationMinutes + ($opts['bufferBeforeMinutes'] ?? 0) + ($opts['bufferAfterMinutes'] ?? 0);
        if ($totalSlotMinutes <= 0) {
            return [];
        }

        $dayTs = $day->getTimestamp();
        $slots = [];
        foreach ($opts['rules'] as $rule) {
            if ((int) ($rule['day_of_week'] ?? -1) !== $dayOfWeek) {
                continue;
            }
            $cursor = (int) ($rule['start_minute'] ?? 0);
            $endMinute = (int) ($rule['end_minute'] ?? 0);
            while ($cursor + $totalSlotMinutes <= $endMinute) {
                $startSec = $dayTs + ($cursor * 60);
                $endSec = $startSec + ($durationMinutes * 60);
                $slots[] = [
                    'start' => gmdate('Y-m-d\TH:i:s', $startSec).'.000Z',
                    'end' => gmdate('Y-m-d\TH:i:s', $endSec).'.000Z',
                    'available' => true,
                ];
                $cursor += $totalSlotMinutes;
            }
        }

        return $slots;
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function dispatch(string $method, string $path, mixed $body = [], array $query = [], ?string $userId = null): array
    {
        $upper = strtoupper($method);
        $cleanPath = '/'.trim($path, '/');
        if ($cleanPath === '/event-types') {
            $cleanPath = '/';
        } elseif (str_starts_with($cleanPath, '/event-types/')) {
            $cleanPath = substr($cleanPath, strlen('/event-types'));
        }

        // Public: GET /by-slug/:slug/availability
        if ($upper === 'GET' && preg_match('#^/by-slug/([^/]+)/availability$#', $cleanPath, $m) === 1) {
            $slug = rawurldecode($m[1]);
            $qv = self::validateAvailabilityQuery($query);
            if ($qv['errors'] !== []) {
                return self::validationError($qv['errors']);
            }
            $et = $this->getEventTypeBySlug($slug);
            if ($et === null) {
                return $this->notFound();
            }
            $rules = $this->listAvailabilityRulesForUser((string) $et['owner_id']);
            $slots = self::generateSlots([
                'date' => $qv['date'],
                'durationMinutes' => (int) $et['duration_minutes'],
                'bufferBeforeMinutes' => (int) $et['buffer_before_minutes'],
                'bufferAfterMinutes' => (int) $et['buffer_after_minutes'],
                'rules' => $rules,
            ]);

            return ['status' => 200, 'body' => ['slots' => $slots, 'duration_minutes' => (int) $et['duration_minutes']]];
        }

        // Public: GET /by-slug/:slug
        if ($upper === 'GET' && preg_match('#^/by-slug/([^/]+)$#', $cleanPath, $m) === 1) {
            $slug = rawurldecode($m[1]);
            $et = $this->getEventTypeBySlug($slug);
            if ($et === null) {
                return $this->notFound();
            }

            return ['status' => 200, 'body' => ['eventType' => $et]];
        }

        // Authed: /availability/rules
        if ($cleanPath === '/availability/rules') {
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }

                return ['status' => 200, 'body' => $this->listAvailabilityRulesForUser($userId)];
            }
            if ($upper === 'PUT') {
                $v = self::validateAvailabilityRules($body);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }

                return ['status' => 200, 'body' => $this->setAvailabilityRulesForUser($userId, $v['data'])];
            }
        }

        // Authed: /
        if ($cleanPath === '/') {
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }

                return ['status' => 200, 'body' => $this->listEventTypesForOwner($userId, ['include_inactive' => true])];
            }
            if ($upper === 'POST') {
                $v = self::validateEventTypePayload(is_array($body) ? $body : [], false);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                try {
                    return ['status' => 201, 'body' => $this->createEventTypeForOwner($userId, $v['data'])];
                } catch (Throwable $e) {
                    if (self::isUniqueViolation($e)) {
                        return ['status' => 409, 'body' => ['error' => 'An event type with this slug already exists']];
                    }
                    throw $e;
                }
            }
        }

        // Authed: /:id
        if (preg_match('#^/([^/]+)$#', $cleanPath, $m) === 1) {
            $id = rawurldecode($m[1]);
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $et = $this->getEventTypeForOwner($id, $userId);

                return $et !== null ? ['status' => 200, 'body' => $et] : $this->notFound();
            }
            if ($upper === 'PUT') {
                $v = self::validateEventTypePayload(is_array($body) ? $body : [], true);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                try {
                    $et = $this->updateEventTypeForOwner($id, $userId, $v['data']);

                    return $et !== null ? ['status' => 200, 'body' => $et] : $this->notFound();
                } catch (Throwable $e) {
                    if (self::isUniqueViolation($e)) {
                        return ['status' => 409, 'body' => ['error' => 'An event type with this slug already exists']];
                    }
                    throw $e;
                }
            }
            if ($upper === 'DELETE') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $ok = $this->deleteEventTypeForOwner($id, $userId);

                return $ok ? ['status' => 204, 'body' => null] : $this->notFound();
            }
        }

        return ['status' => 404, 'body' => ['error' => 'Not found.']];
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
        $result = $this->dispatch(
            $request->method(),
            $request->getPathInfo(),
            $body,
            $request->query->all(),
            is_string($userId) && $userId !== '' ? $userId : null,
        );
        if ($result['status'] === 204) {
            return new Response('', 204);
        }

        return new JsonResponse($result['body'], $result['status']);
    }

    /** @return array{status:int,body:array{error:string}} */
    private function unauthorized(): array
    {
        return [
            'status' => 401,
            'body' => ['error' => $this->i18n->t('resource.error.unauthorized', null, ['defaultValue' => 'Unauthorized.'])],
        ];
    }

    /** @return array{status:int,body:array{error:string}} */
    private function notFound(): array
    {
        return [
            'status' => 404,
            'body' => ['error' => $this->i18n->t('eventType.notFound', null, ['defaultValue' => 'Event type not found'])],
        ];
    }

    /**
     * @param  list<array{field:string,message:string,code:string}>  $errors
     * @return array{status:int,body:array{error:string,errors:list<array{field:string,message:string,code:string}>}}
     */
    private static function validationError(array $errors): array
    {
        return [
            'status' => 400,
            'body' => [
                'error' => 'Validation failed',
                'errors' => $errors,
            ],
        ];
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{date:string,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateAvailabilityQuery(array $query): array
    {
        $date = $query['date'] ?? null;
        if (! is_string($date) || preg_match('/^\d{4}-\d{2}-\d{2}$/', $date) !== 1) {
            return ['date' => '', 'errors' => [['field' => 'date', 'message' => 'date must be YYYY-MM-DD', 'code' => 'invalid_format']]];
        }
        if (! self::isRealCalendarDate($date)) {
            return ['date' => '', 'errors' => [['field' => 'date', 'message' => 'date must be a valid calendar date', 'code' => 'custom']]];
        }

        return ['date' => $date, 'errors' => []];
    }

    /**
     * @return array{data:list<array{day_of_week:int,start_minute:int,end_minute:int,timezone:string}>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateAvailabilityRules(mixed $body): array
    {
        if (! is_array($body) || ! array_is_list($body)) {
            return ['data' => [], 'errors' => [['field' => '', 'message' => 'Expected array', 'code' => 'invalid_type']]];
        }
        $errors = [];
        $data = [];
        foreach ($body as $i => $item) {
            if (! is_array($item)) {
                $errors[] = ['field' => (string) $i, 'message' => 'Expected object', 'code' => 'invalid_type'];

                continue;
            }
            $dow = $item['day_of_week'] ?? null;
            $start = $item['start_minute'] ?? null;
            $end = $item['end_minute'] ?? null;
            $tz = $item['timezone'] ?? null;

            $ok = true;
            if (! is_int($dow) || $dow < 0 || $dow > 6) {
                $errors[] = ['field' => "{$i}.day_of_week", 'message' => 'Invalid day_of_week', 'code' => 'invalid_value'];
                $ok = false;
            }
            if (! is_int($start) || $start < 0 || $start > 1439) {
                $errors[] = ['field' => "{$i}.start_minute", 'message' => 'Invalid start_minute', 'code' => 'invalid_value'];
                $ok = false;
            }
            if (! is_int($end) || $end < 0 || $end > 1440) {
                $errors[] = ['field' => "{$i}.end_minute", 'message' => 'Invalid end_minute', 'code' => 'invalid_value'];
                $ok = false;
            } elseif (is_int($start) && $end <= $start) {
                $errors[] = ['field' => "{$i}.end_minute", 'message' => 'end_minute must be greater than start_minute', 'code' => 'custom'];
                $ok = false;
            }
            if (! is_string($tz) || $tz === '' || mb_strlen($tz, 'UTF-8') > 80) {
                $errors[] = ['field' => "{$i}.timezone", 'message' => 'Invalid timezone', 'code' => 'invalid_type'];
                $ok = false;
            }
            if ($ok) {
                $data[] = [
                    'day_of_week' => $dow,
                    'start_minute' => $start,
                    'end_minute' => $end,
                    'timezone' => $tz,
                ];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateEventTypePayload(array $body, bool $partial): array
    {
        $errors = [];
        $data = [];

        if (! $partial || array_key_exists('name', $body)) {
            $name = $body['name'] ?? null;
            if (! is_string($name) || $name === '' || mb_strlen($name, 'UTF-8') > 120) {
                $errors[] = ['field' => 'name', 'message' => 'Invalid name', 'code' => 'invalid_type'];
            } else {
                $data['name'] = $name;
            }
        }

        if (! $partial || array_key_exists('slug', $body)) {
            $slug = $body['slug'] ?? null;
            if (! is_string($slug) || $slug === '' || strlen($slug) > 80 || preg_match(self::SLUG_REGEX, $slug) !== 1) {
                $errors[] = ['field' => 'slug', 'message' => 'slug must be lowercase kebab-case', 'code' => 'invalid_format'];
            } else {
                $data['slug'] = $slug;
            }
        }

        if (array_key_exists('description', $body)) {
            $desc = $body['description'];
            if ($desc !== null && (! is_string($desc) || mb_strlen($desc, 'UTF-8') > 2000)) {
                $errors[] = ['field' => 'description', 'message' => 'Invalid description', 'code' => 'invalid_type'];
            } else {
                $data['description'] = $desc;
            }
        }

        foreach ([
            'duration_minutes' => [5, 480],
            'buffer_before_minutes' => [0, 240],
            'buffer_after_minutes' => [0, 240],
            'min_notice_minutes' => [0, 10080],
        ] as $field => [$min, $max]) {
            if (array_key_exists($field, $body)) {
                $val = $body[$field];
                if (! is_int($val) || $val < $min || $val > $max) {
                    $errors[] = ['field' => $field, 'message' => "Invalid {$field}", 'code' => 'invalid_value'];
                } else {
                    $data[$field] = $val;
                }
            }
        }

        if (array_key_exists('location_kind', $body)) {
            $lk = $body['location_kind'];
            if (! is_string($lk) || ! in_array($lk, self::LOCATION_KINDS, true)) {
                $errors[] = ['field' => 'location_kind', 'message' => 'Invalid location_kind', 'code' => 'invalid_value'];
            } else {
                $data['location_kind'] = $lk;
            }
        }

        if (array_key_exists('location_value', $body)) {
            $data['location_value'] = $body['location_value'];
        }

        if (array_key_exists('max_per_day', $body)) {
            $mpd = $body['max_per_day'];
            if ($mpd !== null && (! is_int($mpd) || $mpd < 1 || $mpd > 100)) {
                $errors[] = ['field' => 'max_per_day', 'message' => 'Invalid max_per_day', 'code' => 'invalid_value'];
            } else {
                $data['max_per_day'] = $mpd;
            }
        }

        foreach (['requires_confirmation', 'is_active'] as $field) {
            if (array_key_exists($field, $body)) {
                if (! is_bool($body[$field])) {
                    $errors[] = ['field' => $field, 'message' => "Invalid {$field}", 'code' => 'invalid_type'];
                } else {
                    $data[$field] = $body[$field];
                }
            }
        }

        if (array_key_exists('color', $body)) {
            $color = $body['color'];
            if ($color !== null && (! is_string($color) || mb_strlen($color, 'UTF-8') > 40)) {
                $errors[] = ['field' => 'color', 'message' => 'Invalid color', 'code' => 'invalid_type'];
            } else {
                $data['color'] = $color;
            }
        }

        if (array_key_exists('position', $body)) {
            if (! is_int($body['position'])) {
                $errors[] = ['field' => 'position', 'message' => 'Invalid position', 'code' => 'invalid_type'];
            } else {
                $data['position'] = $body['position'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    private static function isRealCalendarDate(string $value): bool
    {
        if (preg_match('/^(\d{4})-(\d{2})-(\d{2})$/', $value, $m) !== 1) {
            return false;
        }

        return checkdate((int) $m[2], (int) $m[3], (int) $m[1]);
    }

    private static function isUniqueViolation(Throwable $error): bool
    {
        $code = (string) $error->getCode();
        if ($code === '23505' || $code === '23000') {
            return true;
        }

        return preg_match('/duplicate key|unique constraint/i', $error->getMessage()) === 1;
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeEventType(array $row): array
    {
        $locationValue = $row['location_value'] ?? null;
        if (is_string($locationValue)) {
            $decoded = json_decode($locationValue, true);
            if (json_last_error() === JSON_ERROR_NONE) {
                $locationValue = $decoded;
            }
        }

        return [
            'id' => (string) ($row['id'] ?? ''),
            'owner_id' => (string) ($row['owner_id'] ?? ''),
            'name' => (string) ($row['name'] ?? ''),
            'slug' => (string) ($row['slug'] ?? ''),
            'description' => isset($row['description']) ? (string) $row['description'] : null,
            'duration_minutes' => (int) ($row['duration_minutes'] ?? 30),
            'location_kind' => (string) ($row['location_kind'] ?? 'video'),
            'location_value' => $locationValue,
            'buffer_before_minutes' => (int) ($row['buffer_before_minutes'] ?? 0),
            'buffer_after_minutes' => (int) ($row['buffer_after_minutes'] ?? 0),
            'min_notice_minutes' => (int) ($row['min_notice_minutes'] ?? 240),
            'max_per_day' => isset($row['max_per_day']) ? (int) $row['max_per_day'] : null,
            'requires_confirmation' => (bool) ($row['requires_confirmation'] ?? false),
            'color' => isset($row['color']) ? (string) $row['color'] : null,
            'is_active' => (bool) ($row['is_active'] ?? true),
            'position' => (int) ($row['position'] ?? 0),
            'created_at' => (string) ($row['created_at'] ?? ''),
            'updated_at' => (string) ($row['updated_at'] ?? ''),
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeRule(array $row): array
    {
        return [
            'id' => (string) ($row['id'] ?? ''),
            'user_id' => (string) ($row['user_id'] ?? ''),
            'day_of_week' => (int) ($row['day_of_week'] ?? 0),
            'start_minute' => (int) ($row['start_minute'] ?? 0),
            'end_minute' => (int) ($row['end_minute'] ?? 0),
            'timezone' => (string) ($row['timezone'] ?? 'UTC'),
            'created_at' => (string) ($row['created_at'] ?? ''),
        ];
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
