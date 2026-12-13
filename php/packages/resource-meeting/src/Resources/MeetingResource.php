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
 * Owner-scoped meetings and nested action items with automatic duration calculation (`@molecule/api-resource-meeting`).
 */
final readonly class MeetingResource
{
    public const string MEETINGS_TABLE = 'meetings';

    public const string ACTION_ITEMS_TABLE = 'meeting_action_items';

    /** @var list<string> */
    public const array MEETING_STATUSES = ['scheduled', 'in_progress', 'completed', 'cancelled'];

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
CREATE TABLE IF NOT EXISTS "meetings" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "title" VARCHAR(255) NOT NULL,
  "description" TEXT,
  "status" VARCHAR(20) NOT NULL DEFAULT 'scheduled'
    CHECK ("status" IN ('scheduled', 'in_progress', 'completed', 'cancelled')),
  "scheduled_at" TEXT,
  "started_at" TEXT,
  "ended_at" TEXT,
  "duration_seconds" INTEGER NOT NULL DEFAULT 0 CHECK ("duration_seconds" >= 0),
  "recording_url" TEXT,
  "transcript" TEXT,
  "summary" TEXT,
  "attendees" TEXT NOT NULL DEFAULT '[]',
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "meetings_owner_id_index" ON "meetings" ("owner_id");
CREATE INDEX IF NOT EXISTS "meetings_status_index" ON "meetings" ("status");
CREATE INDEX IF NOT EXISTS "meetings_scheduled_at_index" ON "meetings" ("scheduled_at" DESC);

CREATE TABLE IF NOT EXISTS "meeting_action_items" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "meeting_id" TEXT NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
  "description" TEXT NOT NULL,
  "assignee" VARCHAR(255),
  "due_date" TEXT,
  "is_completed" INTEGER NOT NULL DEFAULT 0,
  "source_excerpt" TEXT,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "meeting_action_items_meeting_id_index" ON "meeting_action_items" ("meeting_id");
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

    public static function isValidDateInput(string $value): bool
    {
        if ($value === '') {
            return false;
        }
        if (preg_match('/^(\d{4})-(\d{2})-(\d{2})$/', $value, $m) === 1) {
            return checkdate((int) $m[2], (int) $m[3], (int) $m[1]);
        }
        if (preg_match('/^(\d{4})-(\d{2})-(\d{2})[T ]/', $value, $m) === 1) {
            if (! checkdate((int) $m[2], (int) $m[3], (int) $m[1])) {
                return false;
            }
        }
        try {
            $dt = new DateTimeImmutable($value, new DateTimeZone('UTC'));
            $ms = (float) $dt->getTimestamp() * 1000.0;

            return is_finite($ms) && abs($ms) <= 8.64e15;
        } catch (Throwable) {
            return false;
        }
    }

    /**
     * @param  array{status?:?string,page?:int|float|null,limit?:int|float|null}  $opts
     * @return array{data:list<array<string,mixed>>,total:int}
     */
    public function listMeetingsForOwner(string $ownerId, array $opts = []): array
    {
        $rawPage = $opts['page'] ?? 1;
        $page = is_finite((float) $rawPage) && $rawPage >= 1 ? (int) floor((float) $rawPage) : 1;
        $rawLimit = $opts['limit'] ?? 50;
        $limit = is_finite((float) $rawLimit) && $rawLimit >= 1 ? min(200, (int) floor((float) $rawLimit)) : 50;

        $where = [['field' => 'owner_id', 'operator' => '=', 'value' => $ownerId]];
        if (isset($opts['status']) && $opts['status'] !== '') {
            $where[] = ['field' => 'status', 'operator' => '=', 'value' => $opts['status']];
        }
        $offset = ($page - 1) * $limit;
        $rows = $this->store()->findMany(self::MEETINGS_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'scheduled_at', 'direction' => 'desc']],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $this->store()->count(self::MEETINGS_TABLE, $where);

        return [
            'data' => array_map(self::normalizeMeeting(...), $rows),
            'total' => $total,
        ];
    }

    /** @return array<string,mixed>|null */
    public function getMeetingForOwner(string $meetingId, string $ownerId): ?array
    {
        $row = $this->store()->findById(self::MEETINGS_TABLE, $meetingId);
        if ($row === null || ($row['owner_id'] ?? null) !== $ownerId) {
            return null;
        }

        return self::normalizeMeeting($row);
    }

    /**
     * @param  array<string,mixed>  $data
     * @return array<string,mixed>
     */
    public function createMeetingForOwner(string $ownerId, array $data): array
    {
        $now = self::isoNow();
        $scheduledAt = $data['scheduled_at'] ?? null;
        $result = $this->store()->create(self::MEETINGS_TABLE, [
            'owner_id' => $ownerId,
            'title' => $data['title'],
            'description' => $data['description'] ?? null,
            'status' => ($scheduledAt !== null && $scheduledAt !== '') ? 'scheduled' : 'completed',
            'scheduled_at' => $scheduledAt,
            'started_at' => null,
            'ended_at' => null,
            'duration_seconds' => 0,
            'recording_url' => null,
            'transcript' => null,
            'summary' => null,
            'attendees' => $data['attendees'] ?? [],
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        if (! is_array($result['data'] ?? null)) {
            throw new RuntimeException('Failed to create meeting');
        }

        return self::normalizeMeeting($result['data']);
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateMeetingForOwner(string $meetingId, string $ownerId, array $patch): ?array
    {
        $existing = $this->store()->findById(self::MEETINGS_TABLE, $meetingId);
        if ($existing === null || ($existing['owner_id'] ?? null) !== $ownerId) {
            return null;
        }

        $updates = $patch;
        $startCandidate = $patch['started_at'] ?? ($existing['started_at'] ?? null);
        $endCandidate = $patch['ended_at'] ?? ($existing['ended_at'] ?? null);
        if (is_string($startCandidate) && $startCandidate !== '' && is_string($endCandidate) && $endCandidate !== '') {
            $startedMs = self::parseTimestampMs($startCandidate);
            $endedMs = self::parseTimestampMs($endCandidate);
            if ($startedMs !== null && $endedMs !== null && $endedMs > $startedMs) {
                $updates['duration_seconds'] = (int) round(($endedMs - $startedMs) / 1000);
            }
        }
        $updates['updated_at'] = self::isoNow();

        $this->store()->updateById(self::MEETINGS_TABLE, $meetingId, $updates);
        $updated = $this->store()->findById(self::MEETINGS_TABLE, $meetingId);

        return $updated !== null ? self::normalizeMeeting($updated) : null;
    }

    public function deleteMeetingForOwner(string $meetingId, string $ownerId): bool
    {
        $row = $this->store()->findById(self::MEETINGS_TABLE, $meetingId);
        if ($row === null || ($row['owner_id'] ?? null) !== $ownerId) {
            return false;
        }
        $this->store()->deleteById(self::MEETINGS_TABLE, $meetingId);

        return true;
    }

    /** @return list<array<string,mixed>>|null */
    public function listActionItems(string $meetingId, string $ownerId): ?array
    {
        $meeting = $this->getMeetingForOwner($meetingId, $ownerId);
        if ($meeting === null) {
            return null;
        }
        $rows = $this->store()->findMany(self::ACTION_ITEMS_TABLE, [
            'where' => [['field' => 'meeting_id', 'operator' => '=', 'value' => $meetingId]],
            'orderBy' => [['field' => 'created_at', 'direction' => 'asc']],
        ]);

        return array_map(self::normalizeActionItem(...), $rows);
    }

    /**
     * @param  array<string,mixed>  $data
     * @return array<string,mixed>|null
     */
    public function createActionItem(string $meetingId, string $ownerId, array $data): ?array
    {
        $meeting = $this->getMeetingForOwner($meetingId, $ownerId);
        if ($meeting === null) {
            return null;
        }
        $now = self::isoNow();
        $result = $this->store()->create(self::ACTION_ITEMS_TABLE, [
            'meeting_id' => $meetingId,
            'description' => $data['description'],
            'assignee' => $data['assignee'] ?? null,
            'due_date' => $data['due_date'] ?? null,
            'is_completed' => 0,
            'source_excerpt' => $data['source_excerpt'] ?? null,
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        return is_array($result['data'] ?? null) ? self::normalizeActionItem($result['data']) : null;
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateActionItem(string $itemId, string $meetingId, string $ownerId, array $patch): ?array
    {
        $meeting = $this->getMeetingForOwner($meetingId, $ownerId);
        if ($meeting === null) {
            return null;
        }
        $existing = $this->store()->findById(self::ACTION_ITEMS_TABLE, $itemId);
        if ($existing === null || ($existing['meeting_id'] ?? null) !== $meetingId) {
            return null;
        }
        $updates = $patch;
        if (array_key_exists('is_completed', $updates)) {
            $updates['is_completed'] = $updates['is_completed'] ? 1 : 0;
        }
        $updates['updated_at'] = self::isoNow();
        $this->store()->updateById(self::ACTION_ITEMS_TABLE, $itemId, $updates);
        $updated = $this->store()->findById(self::ACTION_ITEMS_TABLE, $itemId);

        return $updated !== null ? self::normalizeActionItem($updated) : null;
    }

    public function deleteActionItem(string $itemId, string $meetingId, string $ownerId): bool
    {
        $meeting = $this->getMeetingForOwner($meetingId, $ownerId);
        if ($meeting === null) {
            return false;
        }
        $item = $this->store()->findById(self::ACTION_ITEMS_TABLE, $itemId);
        if ($item === null || ($item['meeting_id'] ?? null) !== $meetingId) {
            return false;
        }
        $this->store()->deleteById(self::ACTION_ITEMS_TABLE, $itemId);

        return true;
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function dispatch(string $method, string $path, array $body = [], array $query = [], ?string $userId = null): array
    {
        $upper = strtoupper($method);
        $cleanPath = '/'.trim($path, '/');
        if ($cleanPath === '/meetings') {
            $cleanPath = '/';
        } elseif (str_starts_with($cleanPath, '/meetings/')) {
            $cleanPath = substr($cleanPath, strlen('/meetings'));
        }

        // Action item by itemId: PUT|DELETE /:id/action-items/:itemId
        if (preg_match('#^/([^/]+)/action-items/([^/]+)$#', $cleanPath, $m) === 1) {
            $id = rawurldecode($m[1]);
            $itemId = rawurldecode($m[2]);
            if ($upper === 'PUT') {
                $v = self::validateActionItemPayload($body, true);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                if (! self::isUuid($id) || ! self::isUuid($itemId)) {
                    return $this->actionItemNotFound();
                }
                $item = $this->updateActionItem($itemId, $id, $userId, $v['data']);

                return $item !== null ? ['status' => 200, 'body' => $item] : $this->actionItemNotFound();
            }
            if ($upper === 'DELETE') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                if (! self::isUuid($id) || ! self::isUuid($itemId)) {
                    return $this->actionItemNotFound();
                }
                $ok = $this->deleteActionItem($itemId, $id, $userId);

                return $ok ? ['status' => 204, 'body' => null] : $this->actionItemNotFound();
            }
        }

        // Action items collection: GET|POST /:id/action-items
        if (preg_match('#^/([^/]+)/action-items$#', $cleanPath, $m) === 1) {
            $id = rawurldecode($m[1]);
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                if (! self::isUuid($id)) {
                    return $this->meetingNotFound();
                }
                $items = $this->listActionItems($id, $userId);

                return $items !== null ? ['status' => 200, 'body' => $items] : $this->meetingNotFound();
            }
            if ($upper === 'POST') {
                $v = self::validateActionItemPayload($body, false);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                if (! self::isUuid($id)) {
                    return $this->meetingNotFound();
                }
                $item = $this->createActionItem($id, $userId, $v['data']);

                return $item !== null ? ['status' => 201, 'body' => $item] : $this->meetingNotFound();
            }
        }

        // Meetings collection: GET|POST /
        if ($cleanPath === '/') {
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $opts = [];
                if (is_string($query['status'] ?? null) && $query['status'] !== '') {
                    $opts['status'] = $query['status'];
                }
                if (is_string($query['page'] ?? null) && is_numeric($query['page'])) {
                    $opts['page'] = (float) $query['page'];
                } elseif (is_int($query['page'] ?? null) || is_float($query['page'] ?? null)) {
                    $opts['page'] = $query['page'];
                }
                if (is_string($query['limit'] ?? null) && is_numeric($query['limit'])) {
                    $opts['limit'] = (float) $query['limit'];
                } elseif (is_int($query['limit'] ?? null) || is_float($query['limit'] ?? null)) {
                    $opts['limit'] = $query['limit'];
                }

                return ['status' => 200, 'body' => $this->listMeetingsForOwner($userId, $opts)];
            }
            if ($upper === 'POST') {
                $v = self::validateMeetingCreate($body);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }

                return ['status' => 201, 'body' => $this->createMeetingForOwner($userId, $v['data'])];
            }
        }

        // Single meeting: GET|PUT|DELETE /:id
        if (preg_match('#^/([^/]+)$#', $cleanPath, $m) === 1) {
            $id = rawurldecode($m[1]);
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                if (! self::isUuid($id)) {
                    return $this->meetingNotFound();
                }
                $meeting = $this->getMeetingForOwner($id, $userId);

                return $meeting !== null ? ['status' => 200, 'body' => $meeting] : $this->meetingNotFound();
            }
            if ($upper === 'PUT') {
                $v = self::validateMeetingUpdate($body);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                if (! self::isUuid($id)) {
                    return $this->meetingNotFound();
                }
                $meeting = $this->updateMeetingForOwner($id, $userId, $v['data']);

                return $meeting !== null ? ['status' => 200, 'body' => $meeting] : $this->meetingNotFound();
            }
            if ($upper === 'DELETE') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                if (! self::isUuid($id)) {
                    return $this->meetingNotFound();
                }
                $ok = $this->deleteMeetingForOwner($id, $userId);

                return $ok ? ['status' => 204, 'body' => null] : $this->meetingNotFound();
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
    private function meetingNotFound(): array
    {
        return [
            'status' => 404,
            'body' => ['error' => $this->i18n->t('meeting.notFound', null, ['defaultValue' => 'Meeting not found'])],
        ];
    }

    /** @return array{status:int,body:array{error:string}} */
    private function actionItemNotFound(): array
    {
        return [
            'status' => 404,
            'body' => ['error' => $this->i18n->t('actionItem.notFound', null, ['defaultValue' => 'Action item not found'])],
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
            'body' => ['error' => 'Validation failed', 'errors' => $errors],
        ];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateMeetingCreate(array $body): array
    {
        $errors = [];
        $data = [];
        $title = $body['title'] ?? null;
        if (! is_string($title) || $title === '' || mb_strlen($title, 'UTF-8') > 255) {
            $errors[] = ['field' => 'title', 'message' => 'Invalid title', 'code' => 'invalid_type'];
        } else {
            $data['title'] = $title;
        }
        if (array_key_exists('description', $body)) {
            $desc = $body['description'];
            if ($desc !== null && (! is_string($desc) || mb_strlen($desc, 'UTF-8') > 2000)) {
                $errors[] = ['field' => 'description', 'message' => 'Invalid description', 'code' => 'invalid_type'];
            } else {
                $data['description'] = $desc;
            }
        }
        if (array_key_exists('scheduled_at', $body)) {
            $val = $body['scheduled_at'];
            if ($val !== null && (! is_string($val) || ! self::isValidDateInput($val))) {
                $errors[] = ['field' => 'scheduled_at', 'message' => 'Invalid date', 'code' => 'custom'];
            } else {
                $data['scheduled_at'] = $val;
            }
        }
        if (array_key_exists('attendees', $body)) {
            $att = self::validateAttendees($body['attendees']);
            if ($att['errors'] !== []) {
                array_push($errors, ...$att['errors']);
            } else {
                $data['attendees'] = $att['data'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateMeetingUpdate(array $body): array
    {
        $errors = [];
        $data = [];
        if (array_key_exists('title', $body)) {
            $title = $body['title'];
            if (! is_string($title) || $title === '' || mb_strlen($title, 'UTF-8') > 255) {
                $errors[] = ['field' => 'title', 'message' => 'Invalid title', 'code' => 'invalid_type'];
            } else {
                $data['title'] = $title;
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
        if (array_key_exists('status', $body)) {
            $status = $body['status'];
            if (! is_string($status) || ! in_array($status, self::MEETING_STATUSES, true)) {
                $errors[] = ['field' => 'status', 'message' => 'Invalid status', 'code' => 'invalid_value'];
            } else {
                $data['status'] = $status;
            }
        }
        foreach (['scheduled_at', 'started_at', 'ended_at'] as $field) {
            if (array_key_exists($field, $body)) {
                $val = $body[$field];
                if ($val !== null && (! is_string($val) || ! self::isValidDateInput($val))) {
                    $errors[] = ['field' => $field, 'message' => 'Invalid date', 'code' => 'custom'];
                } else {
                    $data[$field] = $val;
                }
            }
        }
        if (array_key_exists('recording_url', $body)) {
            $url = $body['recording_url'];
            if ($url !== null && (! is_string($url) || filter_var($url, FILTER_VALIDATE_URL) === false)) {
                $errors[] = ['field' => 'recording_url', 'message' => 'Invalid URL', 'code' => 'invalid_format'];
            } else {
                $data['recording_url'] = $url;
            }
        }
        foreach (['transcript', 'summary'] as $field) {
            if (array_key_exists($field, $body)) {
                $val = $body[$field];
                if ($val !== null && ! is_string($val)) {
                    $errors[] = ['field' => $field, 'message' => "Invalid {$field}", 'code' => 'invalid_type'];
                } else {
                    $data[$field] = $val;
                }
            }
        }
        if (array_key_exists('attendees', $body)) {
            $att = self::validateAttendees($body['attendees']);
            if ($att['errors'] !== []) {
                array_push($errors, ...$att['errors']);
            } else {
                $data['attendees'] = $att['data'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @return array{data:list<array{name:string,email?:string}>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateAttendees(mixed $raw): array
    {
        if (! is_array($raw) || ! array_is_list($raw)) {
            return ['data' => [], 'errors' => [['field' => 'attendees', 'message' => 'Expected array', 'code' => 'invalid_type']]];
        }
        $errors = [];
        $data = [];
        foreach ($raw as $i => $item) {
            if (! is_array($item)) {
                $errors[] = ['field' => "attendees.{$i}", 'message' => 'Expected object', 'code' => 'invalid_type'];

                continue;
            }
            $name = $item['name'] ?? null;
            if (! is_string($name) || $name === '') {
                $errors[] = ['field' => "attendees.{$i}.name", 'message' => 'Required', 'code' => 'invalid_type'];

                continue;
            }
            $entry = ['name' => $name];
            if (array_key_exists('email', $item)) {
                $email = $item['email'];
                if (! is_string($email) || filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
                    $errors[] = ['field' => "attendees.{$i}.email", 'message' => 'Invalid email', 'code' => 'invalid_format'];

                    continue;
                }
                $entry['email'] = $email;
            }
            $data[] = $entry;
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateActionItemPayload(array $body, bool $partial): array
    {
        $errors = [];
        $data = [];
        if (! $partial || array_key_exists('description', $body)) {
            $desc = $body['description'] ?? null;
            if (! is_string($desc) || $desc === '' || mb_strlen($desc, 'UTF-8') > 2000) {
                $errors[] = ['field' => 'description', 'message' => 'Invalid description', 'code' => 'invalid_type'];
            } else {
                $data['description'] = $desc;
            }
        }
        foreach (['assignee', 'source_excerpt'] as $field) {
            if (array_key_exists($field, $body)) {
                $val = $body[$field];
                if ($val !== null && ! is_string($val)) {
                    $errors[] = ['field' => $field, 'message' => "Invalid {$field}", 'code' => 'invalid_type'];
                } else {
                    $data[$field] = $val;
                }
            }
        }
        if (array_key_exists('due_date', $body)) {
            $val = $body['due_date'];
            if ($val !== null && (! is_string($val) || ! self::isValidDateInput($val))) {
                $errors[] = ['field' => 'due_date', 'message' => 'Invalid date', 'code' => 'custom'];
            } else {
                $data['due_date'] = $val;
            }
        }
        if ($partial && array_key_exists('is_completed', $body)) {
            if (! is_bool($body['is_completed'])) {
                $errors[] = ['field' => 'is_completed', 'message' => 'Expected boolean', 'code' => 'invalid_type'];
            } else {
                $data['is_completed'] = $body['is_completed'];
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
    private static function normalizeMeeting(array $row): array
    {
        $attendees = $row['attendees'] ?? [];
        if (is_string($attendees)) {
            $decoded = json_decode($attendees, true);
            $attendees = is_array($decoded) ? $decoded : [];
        }

        return [
            'id' => (string) ($row['id'] ?? ''),
            'owner_id' => (string) ($row['owner_id'] ?? ''),
            'title' => (string) ($row['title'] ?? ''),
            'description' => isset($row['description']) ? (string) $row['description'] : null,
            'status' => (string) ($row['status'] ?? 'scheduled'),
            'scheduled_at' => isset($row['scheduled_at']) ? (string) $row['scheduled_at'] : null,
            'started_at' => isset($row['started_at']) ? (string) $row['started_at'] : null,
            'ended_at' => isset($row['ended_at']) ? (string) $row['ended_at'] : null,
            'duration_seconds' => (int) ($row['duration_seconds'] ?? 0),
            'recording_url' => isset($row['recording_url']) ? (string) $row['recording_url'] : null,
            'transcript' => isset($row['transcript']) ? (string) $row['transcript'] : null,
            'summary' => isset($row['summary']) ? (string) $row['summary'] : null,
            'attendees' => is_array($attendees) ? $attendees : [],
            'created_at' => (string) ($row['created_at'] ?? ''),
            'updated_at' => (string) ($row['updated_at'] ?? ''),
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeActionItem(array $row): array
    {
        return [
            'id' => (string) ($row['id'] ?? ''),
            'meeting_id' => (string) ($row['meeting_id'] ?? ''),
            'description' => (string) ($row['description'] ?? ''),
            'assignee' => isset($row['assignee']) ? (string) $row['assignee'] : null,
            'due_date' => isset($row['due_date']) ? (string) $row['due_date'] : null,
            'is_completed' => (bool) ($row['is_completed'] ?? false),
            'source_excerpt' => isset($row['source_excerpt']) ? (string) $row['source_excerpt'] : null,
            'created_at' => (string) ($row['created_at'] ?? ''),
            'updated_at' => (string) ($row['updated_at'] ?? ''),
        ];
    }

    private static function parseTimestampMs(string $value): ?int
    {
        try {
            $dt = (new DateTimeImmutable($value, new DateTimeZone('UTC')))->setTimezone(new DateTimeZone('UTC'));

            return (int) $dt->format('Uv');
        } catch (Throwable) {
            return null;
        }
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
