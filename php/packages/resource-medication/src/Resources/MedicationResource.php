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
 * Owner-scoped medication tracking, dose logging, and adherence rate calculation (`@molecule/api-resource-medication`).
 */
final readonly class MedicationResource
{
    public const string MEDS_TABLE = 'medications';

    public const string LOGS_TABLE = 'medication_logs';

    /** @var list<string> */
    public const array MEDICATION_FREQUENCIES = [
        'once',
        'daily',
        'twice_daily',
        'three_times_daily',
        'four_times_daily',
        'as_needed',
        'weekly',
        'custom',
    ];

    /** @var list<string> */
    public const array LOG_STATUSES = ['taken', 'skipped', 'late', 'missed'];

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
CREATE TABLE IF NOT EXISTS "medications" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "generic_name" VARCHAR(255),
  "dosage" VARCHAR(80) NOT NULL,
  "unit" VARCHAR(40),
  "frequency" VARCHAR(40) NOT NULL DEFAULT 'daily'
    CHECK ("frequency" IN ('once', 'daily', 'twice_daily', 'three_times_daily', 'four_times_daily', 'as_needed', 'weekly', 'custom')),
  "times_of_day" TEXT NOT NULL DEFAULT '[]',
  "start_date" TEXT,
  "end_date" TEXT,
  "notes" TEXT,
  "is_active" INTEGER NOT NULL DEFAULT 1,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "medications_owner_id_index" ON "medications" ("owner_id");
CREATE INDEX IF NOT EXISTS "medications_is_active_index" ON "medications" ("is_active");

CREATE TABLE IF NOT EXISTS "medication_logs" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "medication_id" TEXT NOT NULL REFERENCES "medications"("id") ON DELETE CASCADE,
  "owner_id" TEXT NOT NULL,
  "taken_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "status" VARCHAR(20) NOT NULL DEFAULT 'taken' CHECK ("status" IN ('taken', 'skipped', 'late', 'missed')),
  "notes" TEXT,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "medication_logs_medication_id_index" ON "medication_logs" ("medication_id");
CREATE INDEX IF NOT EXISTS "medication_logs_owner_taken_at_index" ON "medication_logs" ("owner_id", "taken_at" DESC);
SQL;
    }

    public static function installSchema(PDO|Connection $db): void
    {
        $pdo = $db instanceof Connection ? $db->getPdo() : $db;
        foreach (array_filter(array_map('trim', explode(';', self::schemaSql()))) as $statement) {
            $pdo->exec($statement);
        }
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
     * @param  array{include_inactive?:bool}  $opts
     * @return list<array<string,mixed>>
     */
    public function listMedicationsForOwner(string $ownerId, array $opts = []): array
    {
        $where = [['field' => 'owner_id', 'operator' => '=', 'value' => $ownerId]];
        if (! ($opts['include_inactive'] ?? false)) {
            $where[] = ['field' => 'is_active', 'operator' => '=', 'value' => 1];
        }
        $rows = $this->store()->findMany(self::MEDS_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'name', 'direction' => 'asc']],
        ]);

        return array_map(self::normalizeMedication(...), $rows);
    }

    /** @return array<string,mixed>|null */
    public function getMedicationForOwner(string $medicationId, string $ownerId): ?array
    {
        $row = $this->store()->findById(self::MEDS_TABLE, $medicationId);
        if ($row === null || ($row['owner_id'] ?? null) !== $ownerId) {
            return null;
        }

        return self::normalizeMedication($row);
    }

    /**
     * @param  array<string,mixed>  $data
     * @return array<string,mixed>
     */
    public function createMedicationForOwner(string $ownerId, array $data): array
    {
        $now = self::isoNow();
        $result = $this->store()->create(self::MEDS_TABLE, [
            'owner_id' => $ownerId,
            'name' => $data['name'],
            'generic_name' => $data['generic_name'] ?? null,
            'dosage' => $data['dosage'],
            'unit' => $data['unit'] ?? null,
            'frequency' => $data['frequency'] ?? 'daily',
            'times_of_day' => $data['times_of_day'] ?? [],
            'start_date' => $data['start_date'] ?? null,
            'end_date' => $data['end_date'] ?? null,
            'notes' => $data['notes'] ?? null,
            'is_active' => 1,
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        if (! is_array($result['data'] ?? null)) {
            throw new RuntimeException('Failed to create medication');
        }

        return self::normalizeMedication($result['data']);
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateMedicationForOwner(string $medicationId, string $ownerId, array $patch): ?array
    {
        $existing = $this->store()->findById(self::MEDS_TABLE, $medicationId);
        if ($existing === null || ($existing['owner_id'] ?? null) !== $ownerId) {
            return null;
        }
        $updates = $patch;
        if (array_key_exists('is_active', $updates)) {
            $updates['is_active'] = $updates['is_active'] ? 1 : 0;
        }
        $updates['updated_at'] = self::isoNow();
        $this->store()->updateById(self::MEDS_TABLE, $medicationId, $updates);
        $updated = $this->store()->findById(self::MEDS_TABLE, $medicationId);

        return $updated !== null ? self::normalizeMedication($updated) : null;
    }

    public function deleteMedicationForOwner(string $medicationId, string $ownerId): bool
    {
        $row = $this->store()->findById(self::MEDS_TABLE, $medicationId);
        if ($row === null || ($row['owner_id'] ?? null) !== $ownerId) {
            return false;
        }
        $this->store()->deleteById(self::MEDS_TABLE, $medicationId);

        return true;
    }

    /**
     * @param  array{taken_at?:string,status?:string,notes?:?string}  $data
     * @return array<string,mixed>|null
     */
    public function logDose(string $medicationId, string $ownerId, array $data): ?array
    {
        $med = $this->getMedicationForOwner($medicationId, $ownerId);
        if ($med === null) {
            return null;
        }
        $now = self::isoNow();
        $result = $this->store()->create(self::LOGS_TABLE, [
            'medication_id' => $medicationId,
            'owner_id' => $ownerId,
            'taken_at' => $data['taken_at'] ?? $now,
            'status' => $data['status'] ?? 'taken',
            'notes' => $data['notes'] ?? null,
            'created_at' => $now,
        ]);

        return is_array($result['data'] ?? null) ? self::normalizeLog($result['data']) : null;
    }

    /**
     * @param  array{from?:string,to?:string,limit?:int}  $opts
     * @return list<array<string,mixed>>|null
     */
    public function listLogs(string $medicationId, string $ownerId, array $opts = []): ?array
    {
        $med = $this->getMedicationForOwner($medicationId, $ownerId);
        if ($med === null) {
            return null;
        }
        $where = [
            ['field' => 'medication_id', 'operator' => '=', 'value' => $medicationId],
            ['field' => 'owner_id', 'operator' => '=', 'value' => $ownerId],
        ];
        if (isset($opts['from']) && $opts['from'] !== '') {
            $where[] = ['field' => 'taken_at', 'operator' => '>=', 'value' => $opts['from']];
        }
        if (isset($opts['to']) && $opts['to'] !== '') {
            $where[] = ['field' => 'taken_at', 'operator' => '<=', 'value' => $opts['to']];
        }
        $rows = $this->store()->findMany(self::LOGS_TABLE, [
            'where' => $where,
            'orderBy' => [['field' => 'taken_at', 'direction' => 'desc']],
            'limit' => $opts['limit'] ?? 200,
        ]);

        return array_map(self::normalizeLog(...), $rows);
    }

    /** @return array{taken:int,total:int,rate:int|float} */
    public function adherenceRate(string $ownerId, string $from, string $to): array
    {
        $where = [
            ['field' => 'owner_id', 'operator' => '=', 'value' => $ownerId],
            ['field' => 'taken_at', 'operator' => '>=', 'value' => $from],
            ['field' => 'taken_at', 'operator' => '<=', 'value' => $to],
        ];
        $total = $this->store()->count(self::LOGS_TABLE, $where);
        $taken = $this->store()->count(self::LOGS_TABLE, [
            ...$where,
            ['field' => 'status', 'operator' => '=', 'value' => 'taken'],
        ]);

        return [
            'taken' => $taken,
            'total' => $total,
            'rate' => $total > 0 ? $taken / $total : 0,
        ];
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
        if ($cleanPath === '/medications') {
            $cleanPath = '/';
        } elseif (str_starts_with($cleanPath, '/medications/')) {
            $cleanPath = substr($cleanPath, strlen('/medications'));
        }

        // GET /adherence
        if ($upper === 'GET' && $cleanPath === '/adherence') {
            if ($userId === null || $userId === '') {
                return $this->unauthorized();
            }
            if (
                (array_key_exists('from', $query) && (! is_string($query['from']) || ! self::isValidDateInput($query['from'])))
                || (array_key_exists('to', $query) && (! is_string($query['to']) || ! self::isValidDateInput($query['to'])))
            ) {
                return $this->badRequest();
            }
            $now = new DateTimeImmutable('now', new DateTimeZone('UTC'));
            $from = is_string($query['from'] ?? null)
                ? $query['from']
                : $now->modify('-30 days')->format('Y-m-d\TH:i:s.v\Z');
            $to = is_string($query['to'] ?? null)
                ? $query['to']
                : $now->format('Y-m-d\TH:i:s.v\Z');

            return ['status' => 200, 'body' => $this->adherenceRate($userId, $from, $to)];
        }

        // GET / and POST /
        if ($cleanPath === '/') {
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }

                return ['status' => 200, 'body' => $this->listMedicationsForOwner($userId, ['include_inactive' => true])];
            }
            if ($upper === 'POST') {
                $v = self::validateMedicationPayload($body, false);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }

                return ['status' => 201, 'body' => $this->createMedicationForOwner($userId, $v['data'])];
            }
        }

        // GET /:id/logs and POST /:id/logs
        if (preg_match('#^/([^/]+)/logs$#', $cleanPath, $m) === 1) {
            $id = rawurldecode($m[1]);
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                if (
                    (array_key_exists('from', $query) && (! is_string($query['from']) || ! self::isValidDateInput($query['from'])))
                    || (array_key_exists('to', $query) && (! is_string($query['to']) || ! self::isValidDateInput($query['to'])))
                ) {
                    return $this->badRequest();
                }
                $opts = [];
                if (is_string($query['from'] ?? null)) {
                    $opts['from'] = $query['from'];
                }
                if (is_string($query['to'] ?? null)) {
                    $opts['to'] = $query['to'];
                }
                $logs = $this->listLogs($id, $userId, $opts);

                return $logs !== null ? ['status' => 200, 'body' => $logs] : $this->notFound();
            }
            if ($upper === 'POST') {
                $v = self::validateLogCreate($body);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $log = $this->logDose($id, $userId, $v['data']);

                return $log !== null ? ['status' => 201, 'body' => $log] : $this->notFound();
            }
        }

        // GET|PUT|DELETE /:id
        if (preg_match('#^/([^/]+)$#', $cleanPath, $m) === 1) {
            $id = rawurldecode($m[1]);
            if ($upper === 'GET') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $med = $this->getMedicationForOwner($id, $userId);

                return $med !== null ? ['status' => 200, 'body' => $med] : $this->notFound();
            }
            if ($upper === 'PUT') {
                $v = self::validateMedicationPayload($body, true);
                if ($v['errors'] !== []) {
                    return self::validationError($v['errors']);
                }
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $med = $this->updateMedicationForOwner($id, $userId, $v['data']);

                return $med !== null ? ['status' => 200, 'body' => $med] : $this->notFound();
            }
            if ($upper === 'DELETE') {
                if ($userId === null || $userId === '') {
                    return $this->unauthorized();
                }
                $ok = $this->deleteMedicationForOwner($id, $userId);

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

    /** @return array{status:int,body:array{error:string,errorKey:string}} */
    private function badRequest(): array
    {
        return [
            'status' => 400,
            'body' => [
                'error' => $this->i18n->t('resource.error.badRequest', null, ['defaultValue' => 'Bad request.']),
                'errorKey' => 'resource.error.badRequest',
            ],
        ];
    }

    /** @return array{status:int,body:array{error:string}} */
    private function notFound(): array
    {
        return [
            'status' => 404,
            'body' => ['error' => $this->i18n->t('medication.notFound', null, ['defaultValue' => 'Medication not found'])],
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
    private static function validateMedicationPayload(array $body, bool $partial): array
    {
        $errors = [];
        $data = [];

        if (! $partial || array_key_exists('name', $body)) {
            $name = $body['name'] ?? null;
            if (! is_string($name) || $name === '' || mb_strlen($name, 'UTF-8') > 255) {
                $errors[] = ['field' => 'name', 'message' => 'Invalid name', 'code' => 'invalid_type'];
            } else {
                $data['name'] = $name;
            }
        }
        if (array_key_exists('generic_name', $body)) {
            $gn = $body['generic_name'];
            if ($gn !== null && (! is_string($gn) || mb_strlen($gn, 'UTF-8') > 255)) {
                $errors[] = ['field' => 'generic_name', 'message' => 'Invalid generic_name', 'code' => 'invalid_type'];
            } else {
                $data['generic_name'] = $gn;
            }
        }
        if (! $partial || array_key_exists('dosage', $body)) {
            $dosage = $body['dosage'] ?? null;
            if (! is_string($dosage) || $dosage === '' || mb_strlen($dosage, 'UTF-8') > 80) {
                $errors[] = ['field' => 'dosage', 'message' => 'Invalid dosage', 'code' => 'invalid_type'];
            } else {
                $data['dosage'] = $dosage;
            }
        }
        if (array_key_exists('unit', $body)) {
            $unit = $body['unit'];
            if ($unit !== null && (! is_string($unit) || mb_strlen($unit, 'UTF-8') > 40)) {
                $errors[] = ['field' => 'unit', 'message' => 'Invalid unit', 'code' => 'invalid_type'];
            } else {
                $data['unit'] = $unit;
            }
        }
        if (array_key_exists('frequency', $body)) {
            $freq = $body['frequency'];
            if (! is_string($freq) || ! in_array($freq, self::MEDICATION_FREQUENCIES, true)) {
                $errors[] = ['field' => 'frequency', 'message' => 'Invalid frequency', 'code' => 'invalid_value'];
            } else {
                $data['frequency'] = $freq;
            }
        }
        if (array_key_exists('times_of_day', $body)) {
            $times = $body['times_of_day'];
            if (! is_array($times) || ! array_is_list($times)) {
                $errors[] = ['field' => 'times_of_day', 'message' => 'Expected array', 'code' => 'invalid_type'];
            } else {
                $parsed = [];
                foreach ($times as $i => $t) {
                    if (! is_string($t) || preg_match('/^\d{2}:\d{2}$/', $t) !== 1) {
                        $errors[] = ['field' => "times_of_day.{$i}", 'message' => 'Expected HH:MM', 'code' => 'invalid_format'];
                    } else {
                        $parsed[] = $t;
                    }
                }
                $data['times_of_day'] = $parsed;
            }
        }
        foreach (['start_date', 'end_date'] as $field) {
            if (array_key_exists($field, $body)) {
                $val = $body[$field];
                if ($val !== null && (! is_string($val) || ! self::isValidDateInput($val))) {
                    $errors[] = ['field' => $field, 'message' => 'Invalid date', 'code' => 'custom'];
                } else {
                    $data[$field] = $val;
                }
            }
        }
        if (array_key_exists('notes', $body)) {
            $notes = $body['notes'];
            if ($notes !== null && (! is_string($notes) || mb_strlen($notes, 'UTF-8') > 2000)) {
                $errors[] = ['field' => 'notes', 'message' => 'Invalid notes', 'code' => 'invalid_type'];
            } else {
                $data['notes'] = $notes;
            }
        }
        if ($partial && array_key_exists('is_active', $body)) {
            if (! is_bool($body['is_active'])) {
                $errors[] = ['field' => 'is_active', 'message' => 'Expected boolean', 'code' => 'invalid_type'];
            } else {
                $data['is_active'] = $body['is_active'];
            }
        }

        return ['data' => $data, 'errors' => $errors];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array{taken_at?:string,status?:string,notes?:?string},errors:list<array{field:string,message:string,code:string}>}
     */
    private static function validateLogCreate(array $body): array
    {
        $errors = [];
        $data = [];
        if (array_key_exists('taken_at', $body)) {
            $val = $body['taken_at'];
            if (! is_string($val) || ! self::isValidDateInput($val)) {
                $errors[] = ['field' => 'taken_at', 'message' => 'Invalid date', 'code' => 'custom'];
            } else {
                $data['taken_at'] = $val;
            }
        }
        if (array_key_exists('status', $body)) {
            $status = $body['status'];
            if (! is_string($status) || ! in_array($status, self::LOG_STATUSES, true)) {
                $errors[] = ['field' => 'status', 'message' => 'Invalid status', 'code' => 'invalid_value'];
            } else {
                $data['status'] = $status;
            }
        }
        if (array_key_exists('notes', $body)) {
            $notes = $body['notes'];
            if ($notes !== null && (! is_string($notes) || mb_strlen($notes, 'UTF-8') > 2000)) {
                $errors[] = ['field' => 'notes', 'message' => 'Invalid notes', 'code' => 'invalid_type'];
            } else {
                $data['notes'] = $notes;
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
    private static function normalizeMedication(array $row): array
    {
        $times = $row['times_of_day'] ?? [];
        if (is_string($times)) {
            $decoded = json_decode($times, true);
            $times = is_array($decoded) ? $decoded : [];
        }
        $timesList = [];
        if (is_array($times)) {
            foreach ($times as $t) {
                if (is_scalar($t)) {
                    $timesList[] = (string) $t;
                }
            }
        }

        return [
            'id' => (string) ($row['id'] ?? ''),
            'owner_id' => (string) ($row['owner_id'] ?? ''),
            'name' => (string) ($row['name'] ?? ''),
            'generic_name' => isset($row['generic_name']) ? (string) $row['generic_name'] : null,
            'dosage' => (string) ($row['dosage'] ?? ''),
            'unit' => isset($row['unit']) ? (string) $row['unit'] : null,
            'frequency' => (string) ($row['frequency'] ?? 'daily'),
            'times_of_day' => $timesList,
            'start_date' => isset($row['start_date']) ? (string) $row['start_date'] : null,
            'end_date' => isset($row['end_date']) ? (string) $row['end_date'] : null,
            'notes' => isset($row['notes']) ? (string) $row['notes'] : null,
            'is_active' => (bool) ($row['is_active'] ?? true),
            'created_at' => (string) ($row['created_at'] ?? ''),
            'updated_at' => (string) ($row['updated_at'] ?? ''),
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeLog(array $row): array
    {
        return [
            'id' => (string) ($row['id'] ?? ''),
            'medication_id' => (string) ($row['medication_id'] ?? ''),
            'owner_id' => (string) ($row['owner_id'] ?? ''),
            'taken_at' => (string) ($row['taken_at'] ?? ''),
            'status' => (string) ($row['status'] ?? 'taken'),
            'notes' => isset($row['notes']) ? (string) $row['notes'] : null,
            'created_at' => (string) ($row['created_at'] ?? ''),
        ];
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
