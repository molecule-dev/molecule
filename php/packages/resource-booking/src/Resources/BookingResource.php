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
use RangeException;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * Booking/reservation resource with availability slots, conflict detection, and lifecycle state machine (`@molecule/api-resource-booking`).
 */
final readonly class BookingResource
{
    public const string TABLE = 'bookings';

    public const int MAX_BOOKING_DURATION_MINUTES = 525_600;

    /** @var list<string> */
    public const array BOOKING_STATUSES = ['pending', 'confirmed', 'cancelled', 'completed', 'no-show'];

    /** @var array<string,list<string>> */
    public const array STATUS_TRANSITIONS = [
        'pending' => ['confirmed', 'cancelled'],
        'confirmed' => ['cancelled', 'completed', 'no-show'],
        'cancelled' => [],
        'completed' => [],
        'no-show' => [],
    ];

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
CREATE TABLE IF NOT EXISTS "bookings" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "userId" TEXT NOT NULL CHECK (length("userId") > 0),
  "resourceType" TEXT NOT NULL,
  "resourceId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'confirmed', 'cancelled', 'completed', 'no-show')),
  "startTime" TEXT NOT NULL,
  "endTime" TEXT NOT NULL,
  "duration" INTEGER NOT NULL CHECK ("duration" >= 1),
  "notes" TEXT,
  "metadata" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "idx_bookings_userId" ON "bookings" ("userId", "startTime" DESC);
CREATE INDEX IF NOT EXISTS "idx_bookings_resource" ON "bookings" ("resourceType", "resourceId", "startTime");
CREATE INDEX IF NOT EXISTS "idx_bookings_status" ON "bookings" ("status");
CREATE INDEX IF NOT EXISTS "idx_bookings_startTime" ON "bookings" ("startTime");
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
    }

    /** @return list<array{method:string,path:string,handler:string,middlewares:list<string>}> */
    public static function routes(): array
    {
        return [
            ['method' => 'get', 'path' => '/bookings/availability/:resourceType/:resourceId', 'handler' => 'checkAvailability', 'middlewares' => ['authenticate']],
            ['method' => 'post', 'path' => '/bookings', 'handler' => 'book', 'middlewares' => ['authenticate']],
            ['method' => 'get', 'path' => '/bookings', 'handler' => 'getBookings', 'middlewares' => ['authenticate']],
            ['method' => 'get', 'path' => '/bookings/:id', 'handler' => 'getById', 'middlewares' => ['authenticate']],
            ['method' => 'post', 'path' => '/bookings/:id/cancel', 'handler' => 'cancel', 'middlewares' => ['authenticate']],
            ['method' => 'put', 'path' => '/bookings/:id/reschedule', 'handler' => 'reschedule', 'middlewares' => ['authenticate']],
            ['method' => 'post', 'path' => '/bookings/:id/confirm', 'handler' => 'confirm', 'middlewares' => ['authenticate']],
            ['method' => 'post', 'path' => '/bookings/:id/complete', 'handler' => 'complete', 'middlewares' => ['authenticate']],
        ];
    }

    public static function isValidDateString(mixed $value): bool
    {
        if (! is_string($value) || trim($value) === '') {
            return false;
        }
        $trimmed = trim($value);
        if (preg_match('/^(\d{4})-(\d{2})-(\d{2})$/', $trimmed, $m) === 1) {
            return checkdate((int) $m[2], (int) $m[3], (int) $m[1]);
        }
        $ms = self::parseDateMs($trimmed);

        return $ms !== null && abs($ms) <= 8_640_000_000_000_000;
    }

    public static function computeEndTime(string $startTime, int $durationMinutes): string
    {
        $startMs = self::parseDateMs($startTime);
        if ($startMs === null) {
            throw new RangeException('Invalid booking startTime or duration');
        }
        $endMs = $startMs + $durationMinutes * 60_000;
        if (abs($endMs) > 8_640_000_000_000_000) {
            throw new RangeException('Invalid booking startTime or duration');
        }

        return self::msToIso($endMs);
    }

    /**
     * @param  list<array<string,mixed>>  $existingBookings
     * @return list<array{startTime:string,endTime:string,available:bool}>
     */
    public static function generateTimeSlots(string $date, int $durationMinutes, array $existingBookings): array
    {
        $dayMs = self::parseDateMs($date);
        if ($dayMs === null) {
            return [];
        }
        $dayDt = (new DateTimeImmutable('@'.intdiv($dayMs, 1000)))
            ->setTimezone(new DateTimeZone('UTC'))
            ->setTime(0, 0, 0, 0);

        $slotDuration = $durationMinutes > 0
            ? min($durationMinutes, self::MAX_BOOKING_DURATION_MINUTES)
            : 60;

        $slots = [];
        for ($hour = 8; $hour < 20; $hour++) {
            $slotStartDt = $dayDt->setTime($hour, 0, 0, 0);
            $slotStartMs = ((int) $slotStartDt->format('U')) * 1000;
            $slotEndMs = $slotStartMs + $slotDuration * 60_000;

            $overlaps = false;
            foreach ($existingBookings as $b) {
                if (($b['status'] ?? '') === 'cancelled') {
                    continue;
                }
                $bStart = self::parseDateMs((string) ($b['startTime'] ?? ''));
                $bEnd = self::parseDateMs((string) ($b['endTime'] ?? ''));
                if ($bStart !== null && $bEnd !== null && $slotStartMs < $bEnd && $slotEndMs > $bStart) {
                    $overlaps = true;
                    break;
                }
            }

            $slots[] = [
                'startTime' => self::msToIso($slotStartMs),
                'endTime' => self::msToIso($slotEndMs),
                'available' => ! $overlaps,
            ];
        }

        return $slots;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    public static function toBooking(array $row): array
    {
        $booking = [
            'id' => (string) ($row['id'] ?? ''),
            'userId' => (string) ($row['userId'] ?? ''),
            'resourceType' => (string) ($row['resourceType'] ?? ''),
            'resourceId' => (string) ($row['resourceId'] ?? ''),
            'status' => (string) ($row['status'] ?? 'pending'),
            'startTime' => (string) ($row['startTime'] ?? ''),
            'endTime' => (string) ($row['endTime'] ?? ''),
            'duration' => (int) ($row['duration'] ?? 0),
            'createdAt' => (string) ($row['createdAt'] ?? ''),
            'updatedAt' => (string) ($row['updatedAt'] ?? ''),
        ];
        if (isset($row['notes']) && $row['notes'] !== '') {
            $booking['notes'] = (string) $row['notes'];
        }
        $meta = $row['metadata'] ?? null;
        if (is_string($meta) && $meta !== '') {
            $decoded = json_decode($meta, true);
            if (is_array($decoded) && ($decoded === [] || ! array_is_list($decoded))) {
                $booking['metadata'] = $decoded;
            }
        } elseif (is_array($meta) && ($meta === [] || ! array_is_list($meta))) {
            $booking['metadata'] = $meta;
        }

        return $booking;
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function dispatch(string $method, string $path, array $body = [], array $query = [], ?string $userId = null): array
    {
        $upper = strtoupper($method);
        $trimmed = rtrim($path, '/');

        if ($upper === 'GET' && preg_match('#^/bookings/availability/([^/]+)/([^/]+)$#', $trimmed, $m) === 1) {
            return $this->checkAvailability(rawurldecode($m[1]), rawurldecode($m[2]), $query, $userId);
        }
        if ($upper === 'POST' && $trimmed === '/bookings') {
            return $this->book($body, $userId);
        }
        if ($upper === 'GET' && $trimmed === '/bookings') {
            return $this->getBookings($query, $userId);
        }
        if ($upper === 'POST' && preg_match('#^/bookings/([^/]+)/cancel$#', $trimmed, $m) === 1) {
            return $this->cancel(rawurldecode($m[1]), $body, $userId);
        }
        if ($upper === 'PUT' && preg_match('#^/bookings/([^/]+)/reschedule$#', $trimmed, $m) === 1) {
            return $this->reschedule(rawurldecode($m[1]), $body, $userId);
        }
        if ($upper === 'POST' && preg_match('#^/bookings/([^/]+)/confirm$#', $trimmed, $m) === 1) {
            return $this->confirm(rawurldecode($m[1]), $userId);
        }
        if ($upper === 'POST' && preg_match('#^/bookings/([^/]+)/complete$#', $trimmed, $m) === 1) {
            return $this->complete(rawurldecode($m[1]), $userId);
        }
        if ($upper === 'GET' && preg_match('#^/bookings/([^/]+)$#', $trimmed, $m) === 1) {
            return $this->getById(rawurldecode($m[1]), $userId);
        }

        return ['status' => 404, 'body' => ['error' => 'Not found.', 'errorKey' => 'resource.error.notFound']];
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

        return new JsonResponse($result['body'], $result['status']);
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{status:int,body:mixed}
     */
    public function book(array $body, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }

        $resourceType = $body['resourceType'] ?? null;
        $resourceId = $body['resourceId'] ?? null;
        $startTime = $body['startTime'] ?? null;
        $duration = $body['duration'] ?? null;

        if (
            ! is_string($resourceType) || $resourceType === ''
            || ! is_string($resourceId) || $resourceId === ''
            || ! self::isValidDateString($startTime)
            || $duration === null
        ) {
            return $this->error(400, 'booking.error.fieldsRequired', 'resourceType, resourceId, startTime, and duration are required');
        }
        /** @var string $startTime */
        if (! is_int($duration) || $duration < 1 || $duration > self::MAX_BOOKING_DURATION_MINUTES) {
            return $this->error(400, 'booking.error.invalidDuration', 'Duration must be at least 1 minute');
        }

        $endTime = self::computeEndTime($startTime, $duration);

        try {
            $existing = $this->store()->findMany(self::TABLE, [
                'where' => [
                    ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
                    ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
                    ['field' => 'startTime', 'operator' => '<', 'value' => $endTime],
                    ['field' => 'endTime', 'operator' => '>', 'value' => $startTime],
                ],
            ]);
            foreach ($existing as $row) {
                if (($row['status'] ?? '') !== 'cancelled') {
                    return $this->error(409, 'booking.error.conflict', 'The requested time slot is not available');
                }
            }

            $now = self::isoNow();
            $metadata = isset($body['metadata']) && is_array($body['metadata'])
                ? json_encode($body['metadata'] === [] ? (object) [] : $body['metadata'], JSON_THROW_ON_ERROR)
                : null;
            $result = $this->store()->create(self::TABLE, [
                'userId' => $userId,
                'resourceType' => $resourceType,
                'resourceId' => $resourceId,
                'status' => 'pending',
                'startTime' => $startTime,
                'endTime' => $endTime,
                'duration' => $duration,
                'notes' => isset($body['notes']) && is_string($body['notes']) ? $body['notes'] : null,
                'metadata' => $metadata,
                'createdAt' => $now,
                'updatedAt' => $now,
            ]);

            return ['status' => 201, 'body' => self::toBooking($result['data'] ?? [])];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create booking', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'booking.error.createFailed', 'Failed to create booking');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function checkAvailability(string $resourceType, string $resourceId, array $query, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        $date = $query['date'] ?? null;
        if (! self::isValidDateString($date)) {
            return $this->error(400, 'booking.error.dateRequired', 'Query parameter "date" is required');
        }
        /** @var string $date */
        $parsedDuration = self::jsParseInt($query['duration'] ?? null);
        $duration = $parsedDuration !== null && $parsedDuration > 0
            ? min($parsedDuration, self::MAX_BOOKING_DURATION_MINUTES)
            : 60;

        try {
            $dayMs = self::parseDateMs($date);
            if ($dayMs === null) {
                return ['status' => 200, 'body' => []];
            }
            $dayDt = (new DateTimeImmutable('@'.intdiv($dayMs, 1000)))->setTimezone(new DateTimeZone('UTC'));
            $dayStart = $dayDt->setTime(0, 0, 0, 0)->format('Y-m-d\TH:i:s.v\Z');
            $dayEnd = $dayDt->setTime(23, 59, 59, 999000)->format('Y-m-d\TH:i:s.v\Z');

            $rows = $this->store()->findMany(self::TABLE, [
                'where' => [
                    ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
                    ['field' => 'resourceId', 'operator' => '=', 'value' => $resourceId],
                    ['field' => 'startTime', 'operator' => '>=', 'value' => $dayStart],
                    ['field' => 'startTime', 'operator' => '<=', 'value' => $dayEnd],
                ],
            ]);

            return ['status' => 200, 'body' => self::generateTimeSlots($date, $duration, $rows)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to check availability', ['resourceType' => $resourceType, 'resourceId' => $resourceId, 'date' => $date, 'error' => $error]);

            return $this->error(500, 'booking.error.availabilityFailed', 'Failed to check availability');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    public function getBookings(array $query, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        $p = self::jsParseInt($query['page'] ?? null);
        $page = max(1, ($p !== null && $p !== 0) ? $p : 1);
        $l = self::jsParseInt($query['limit'] ?? null);
        $limit = min(100, max(1, ($l !== null && $l !== 0) ? $l : 20));

        try {
            $where = [['field' => 'userId', 'operator' => '=', 'value' => $userId]];
            if (isset($query['status']) && is_string($query['status']) && in_array($query['status'], self::BOOKING_STATUSES, true)) {
                $where[] = ['field' => 'status', 'operator' => '=', 'value' => $query['status']];
            }
            if (isset($query['from']) && is_string($query['from']) && $query['from'] !== '') {
                $where[] = ['field' => 'startTime', 'operator' => '>=', 'value' => $query['from']];
            }
            if (isset($query['to']) && is_string($query['to']) && $query['to'] !== '') {
                $where[] = ['field' => 'startTime', 'operator' => '<=', 'value' => $query['to']];
            }

            $store = $this->store();
            $total = $store->count(self::TABLE, $where);
            $rows = $store->findMany(self::TABLE, [
                'where' => $where,
                'orderBy' => [['field' => 'startTime', 'direction' => 'desc']],
                'limit' => $limit,
                'offset' => ($page - 1) * $limit,
            ]);

            return [
                'status' => 200,
                'body' => [
                    'data' => array_map(self::toBooking(...), $rows),
                    'total' => $total,
                    'page' => $page,
                    'limit' => $limit,
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list bookings', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'booking.error.listFailed', 'Failed to list bookings');
        }
    }

    /** @return array{status:int,body:mixed} */
    public function getById(string $id, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        try {
            $row = $this->store()->findById(self::TABLE, $id);
            if ($row === null) {
                return $this->error(404, 'booking.error.notFound', 'Booking not found');
            }
            if ((string) $row['userId'] !== $userId) {
                return $this->error(403, 'booking.error.forbidden', 'You do not have access to this booking');
            }

            return ['status' => 200, 'body' => self::toBooking($row)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get booking', ['bookingId' => $id, 'error' => $error]);

            return $this->error(500, 'booking.error.getFailed', 'Failed to get booking');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{status:int,body:mixed}
     */
    public function cancel(string $id, array $body, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        try {
            $row = $this->store()->findById(self::TABLE, $id);
            if ($row === null) {
                return $this->error(404, 'booking.error.notFound', 'Booking not found');
            }
            if ((string) $row['userId'] !== $userId) {
                return $this->error(403, 'booking.error.forbidden', 'You do not have access to this booking');
            }
            $status = (string) $row['status'];
            $allowed = self::STATUS_TRANSITIONS[$status] ?? [];
            if (! in_array('cancelled', $allowed, true)) {
                return $this->error(409, 'booking.error.cannotCancel', "Booking cannot be cancelled from '{$status}' status");
            }
            $now = self::isoNow();
            $booking = self::toBooking($row);
            $metadata = isset($booking['metadata']) && is_array($booking['metadata']) ? $booking['metadata'] : [];
            if (isset($body['reason']) && is_string($body['reason']) && $body['reason'] !== '') {
                $metadata['cancellationReason'] = $body['reason'];
            }
            $savedMeta = $metadata !== [] ? json_encode($metadata, JSON_THROW_ON_ERROR) : null;

            $this->store()->updateById(self::TABLE, (string) $row['id'], [
                'status' => 'cancelled',
                'metadata' => $savedMeta,
                'updatedAt' => $now,
            ]);
            $row['status'] = 'cancelled';
            $row['metadata'] = $savedMeta;
            $row['updatedAt'] = $now;

            return ['status' => 200, 'body' => self::toBooking($row)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to cancel booking', ['bookingId' => $id, 'error' => $error]);

            return $this->error(500, 'booking.error.cancelFailed', 'Failed to cancel booking');
        }
    }

    /** @return array{status:int,body:mixed} */
    public function confirm(string $id, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        try {
            $row = $this->store()->findById(self::TABLE, $id);
            if ($row === null) {
                return $this->error(404, 'booking.error.notFound', 'Booking not found');
            }
            if ((string) $row['userId'] !== $userId) {
                return $this->error(403, 'booking.error.forbidden', 'You do not have access to this booking');
            }
            $status = (string) $row['status'];
            $allowed = self::STATUS_TRANSITIONS[$status] ?? [];
            if (! in_array('confirmed', $allowed, true)) {
                return $this->error(409, 'booking.error.cannotConfirm', "Booking cannot be confirmed from '{$status}' status");
            }
            $now = self::isoNow();
            $this->store()->updateById(self::TABLE, (string) $row['id'], ['status' => 'confirmed', 'updatedAt' => $now]);
            $row['status'] = 'confirmed';
            $row['updatedAt'] = $now;

            return ['status' => 200, 'body' => self::toBooking($row)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to confirm booking', ['bookingId' => $id, 'error' => $error]);

            return $this->error(500, 'booking.error.confirmFailed', 'Failed to confirm booking');
        }
    }

    /** @return array{status:int,body:mixed} */
    public function complete(string $id, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        try {
            $row = $this->store()->findById(self::TABLE, $id);
            if ($row === null) {
                return $this->error(404, 'booking.error.notFound', 'Booking not found');
            }
            if ((string) $row['userId'] !== $userId) {
                return $this->error(403, 'booking.error.forbidden', 'You do not have access to this booking');
            }
            $status = (string) $row['status'];
            $allowed = self::STATUS_TRANSITIONS[$status] ?? [];
            if (! in_array('completed', $allowed, true)) {
                return $this->error(409, 'booking.error.cannotComplete', "Booking cannot be completed from '{$status}' status");
            }
            $now = self::isoNow();
            $this->store()->updateById(self::TABLE, (string) $row['id'], ['status' => 'completed', 'updatedAt' => $now]);
            $row['status'] = 'completed';
            $row['updatedAt'] = $now;

            return ['status' => 200, 'body' => self::toBooking($row)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to complete booking', ['bookingId' => $id, 'error' => $error]);

            return $this->error(500, 'booking.error.completeFailed', 'Failed to complete booking');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{status:int,body:mixed}
     */
    public function reschedule(string $id, array $body, ?string $userId): array
    {
        if ($userId === null || $userId === '') {
            return $this->unauthorized();
        }
        $startTime = $body['startTime'] ?? null;
        if (! self::isValidDateString($startTime)) {
            return $this->error(400, 'booking.error.startTimeRequired', 'startTime is required for rescheduling');
        }
        /** @var string $startTime */
        if (array_key_exists('duration', $body)) {
            $dur = $body['duration'];
            if (! is_int($dur) || $dur < 1 || $dur > self::MAX_BOOKING_DURATION_MINUTES) {
                return $this->error(400, 'booking.error.invalidDuration', 'Duration must be at least 1 minute');
            }
        }

        try {
            $row = $this->store()->findById(self::TABLE, $id);
            if ($row === null) {
                return $this->error(404, 'booking.error.notFound', 'Booking not found');
            }
            if ((string) $row['userId'] !== $userId) {
                return $this->error(403, 'booking.error.forbidden', 'You do not have access to this booking');
            }
            $status = (string) $row['status'];
            if ($status !== 'pending' && $status !== 'confirmed') {
                return $this->error(409, 'booking.error.cannotReschedule', "Booking cannot be rescheduled from '{$status}' status");
            }
            $newDuration = array_key_exists('duration', $body) && is_int($body['duration'])
                ? $body['duration']
                : (int) $row['duration'];
            $newEndTime = self::computeEndTime($startTime, $newDuration);

            $existing = $this->store()->findMany(self::TABLE, [
                'where' => [
                    ['field' => 'resourceType', 'operator' => '=', 'value' => $row['resourceType']],
                    ['field' => 'resourceId', 'operator' => '=', 'value' => $row['resourceId']],
                    ['field' => 'startTime', 'operator' => '<', 'value' => $newEndTime],
                    ['field' => 'endTime', 'operator' => '>', 'value' => $startTime],
                ],
            ]);
            foreach ($existing as $other) {
                if ((string) $other['id'] !== (string) $row['id'] && ($other['status'] ?? '') !== 'cancelled') {
                    return $this->error(409, 'booking.error.conflict', 'The requested time slot is not available');
                }
            }

            $now = self::isoNow();
            $this->store()->updateById(self::TABLE, (string) $row['id'], [
                'startTime' => $startTime,
                'endTime' => $newEndTime,
                'duration' => $newDuration,
                'updatedAt' => $now,
            ]);
            $row['startTime'] = $startTime;
            $row['endTime'] = $newEndTime;
            $row['duration'] = $newDuration;
            $row['updatedAt'] = $now;

            return ['status' => 200, 'body' => self::toBooking($row)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to reschedule booking', ['bookingId' => $id, 'error' => $error]);

            return $this->error(500, 'booking.error.rescheduleFailed', 'Failed to reschedule booking');
        }
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function unauthorized(): array
    {
        return $this->error(401, 'booking.error.unauthorized', 'Unauthorized');
    }

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function error(int $status, string $key, string $default): array
    {
        return [
            'status' => $status,
            'body' => [
                'error' => $this->i18n->t($key, null, ['defaultValue' => $default]),
                'errorKey' => $key,
            ],
        ];
    }

    private function store(): DataStore
    {
        return $this->database->getStore();
    }

    private static function parseDateMs(string $value): ?int
    {
        try {
            $dt = new DateTimeImmutable($value, new DateTimeZone('UTC'));

            return ((int) $dt->format('U')) * 1000 + (int) $dt->format('v');
        } catch (Throwable) {
            return null;
        }
    }

    private static function msToIso(int $ms): string
    {
        $sec = intdiv($ms, 1000);
        $rem = $ms % 1000;
        if ($rem < 0) {
            $rem += 1000;
            $sec--;
        }
        $dt = (new DateTimeImmutable('@'.$sec))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').sprintf('.%03dZ', $rem);
    }

    private static function jsParseInt(mixed $value): ?int
    {
        if ($value === null || is_array($value) || is_object($value)) {
            return null;
        }
        if (preg_match('/^\s*([+-]?\d+)/', (string) $value, $m) === 1) {
            return (int) $m[1];
        }

        return null;
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
