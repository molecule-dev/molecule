<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Ramsey\Uuid\Uuid;
use Throwable;

/**
 * Public status page + admin-gated service/incident management resource
 * (`@molecule/api-resource-status-page`).
 */
final class StatusPageResource
{
    public const string SERVICES_TABLE = 'services';

    public const string CHECKS_TABLE = 'checks';

    public const string INCIDENTS_TABLE = 'incidents';

    public const string UPTIME_WINDOWS_TABLE = 'uptimeWindows';

    public const string PERMISSION_ACTION = 'manage';

    public const string PERMISSION_RESOURCE = 'status';

    public const string ADMIN_PERMISSION = 'status:manage';

    /** @var list<string> */
    public const array SERVICE_METHODS = ['GET', 'HEAD', 'POST'];

    /** @var list<string> */
    public const array CHECK_STATUSES = ['up', 'down', 'degraded'];

    /** @var list<string> */
    public const array INCIDENT_SEVERITIES = ['minor', 'major', 'critical'];

    /** @var list<string> */
    public const array INCIDENT_STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'];

    /** @var list<string> */
    public const array UPTIME_WINDOWS = ['1h', '24h', '7d', '30d', '90d'];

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
        $now = $driver === 'pgsql' ? 'current_timestamp' : "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
        $uuid = $driver === 'pgsql' ? 'uuid PRIMARY KEY NOT NULL' : 'TEXT PRIMARY KEY NOT NULL';
        $ts = $driver === 'pgsql' ? 'timestamptz' : 'TEXT';
        $boolTrue = $driver === 'pgsql' ? 'boolean DEFAULT true NOT NULL' : 'INTEGER DEFAULT 1 NOT NULL';
        $boolFalse = $driver === 'pgsql' ? 'boolean DEFAULT false NOT NULL' : 'INTEGER DEFAULT 0 NOT NULL';
        $num63 = $driver === 'pgsql' ? 'numeric(6,3)' : 'REAL';
        $num102 = $driver === 'pgsql' ? 'numeric(10,2)' : 'REAL';

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "services" (
              "id" {$uuid},
              "createdAt" {$ts} DEFAULT {$now} NOT NULL,
              "updatedAt" {$ts} DEFAULT {$now} NOT NULL,
              "name" varchar(255) NOT NULL,
              "url" text NOT NULL,
              "method" varchar(10) DEFAULT 'GET' NOT NULL CHECK ("method" IN ('GET', 'HEAD', 'POST')),
              "expectedStatus" integer DEFAULT 200 NOT NULL,
              "timeoutMs" integer DEFAULT 10000 NOT NULL,
              "intervalMs" integer DEFAULT 60000 NOT NULL,
              "groupName" varchar(255),
              "enabled" {$boolTrue}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "services_name_index" ON "services" ("name")',
            'CREATE INDEX IF NOT EXISTS "services_enabled_index" ON "services" ("enabled")',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "checks" (
              "id" {$uuid},
              "serviceId" TEXT NOT NULL REFERENCES "services"("id") ON DELETE CASCADE,
              "status" varchar(20) NOT NULL CHECK ("status" IN ('up', 'down', 'degraded')),
              "httpStatus" integer,
              "latencyMs" integer CHECK ("latencyMs" >= 0),
              "error" text,
              "checkedAt" {$ts} DEFAULT {$now} NOT NULL
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "checks_checkedAt_index" ON "checks" ("checkedAt")',
            'CREATE INDEX IF NOT EXISTS "checks_serviceId_checkedAt_index" ON "checks" ("serviceId", "checkedAt" DESC)',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "incidents" (
              "id" {$uuid},
              "createdAt" {$ts} DEFAULT {$now} NOT NULL,
              "updatedAt" {$ts} DEFAULT {$now} NOT NULL,
              "serviceId" TEXT NOT NULL REFERENCES "services"("id") ON DELETE CASCADE,
              "title" varchar(500) NOT NULL,
              "description" text,
              "severity" varchar(20) NOT NULL CHECK ("severity" IN ('minor', 'major', 'critical')),
              "status" varchar(20) NOT NULL CHECK ("status" IN ('investigating', 'identified', 'monitoring', 'resolved')),
              "autoDetected" {$boolFalse},
              "startedAt" {$ts} NOT NULL,
              "resolvedAt" {$ts}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "incidents_serviceId_index" ON "incidents" ("serviceId")',
            'CREATE INDEX IF NOT EXISTS "incidents_status_index" ON "incidents" ("status")',
            'CREATE INDEX IF NOT EXISTS "incidents_startedAt_index" ON "incidents" ("startedAt" DESC)',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "uptimeWindows" (
              "id" {$uuid},
              "serviceId" TEXT NOT NULL REFERENCES "services"("id") ON DELETE CASCADE,
              "window" varchar(10) NOT NULL CHECK ("window" IN ('1h', '24h', '7d', '30d', '90d')),
              "uptimePct" {$num63} NOT NULL CHECK ("uptimePct" BETWEEN 0 AND 100),
              "totalChecks" integer NOT NULL CHECK ("totalChecks" >= 0),
              "upChecks" integer NOT NULL CHECK ("upChecks" BETWEEN 0 AND "totalChecks"),
              "avgLatencyMs" {$num102} NOT NULL CHECK ("avgLatencyMs" >= 0)
            )
            SQL,
            'CREATE UNIQUE INDEX IF NOT EXISTS "uptimeWindows_serviceId_window_index" ON "uptimeWindows" ("serviceId", "window")',
        ];
    }

    public function createTables(?string $driver = null): void
    {
        $pool = $this->database->getPool();
        $resolved = $driver ?? $pool->getDriverName();
        if ($resolved === 'sqlite') {
            $pool->statement('PRAGMA foreign_keys = ON');
        }
        foreach (self::schemaSql($resolved) as $sql) {
            $pool->statement($sql);
        }
    }

    /** @param array<string,mixed>|null $session */
    public static function isStatusAdmin(?array $session): bool
    {
        if ($session === null || self::sessionUserId($session) === null) {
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

    /**
     * Record a health check result for a service.
     *
     * @param  array{serviceId:string,status:string,httpStatus?:?int,latencyMs?:?int,error?:?string,checkedAt?:string}  $data
     * @return array<string,mixed>
     */
    public function recordCheck(array $data): array
    {
        $result = $this->database->getStore()->create(self::CHECKS_TABLE, [
            'serviceId' => $data['serviceId'],
            'status' => $data['status'],
            'httpStatus' => $data['httpStatus'] ?? null,
            'latencyMs' => $data['latencyMs'] ?? null,
            'error' => $data['error'] ?? null,
            'checkedAt' => $data['checkedAt'] ?? self::isoNow(),
        ]);
        /** @var array<string,mixed> $row */
        $row = $result['data'];

        return self::normalizeCheck($row);
    }

    /**
     * Persist an uptime window record for a service.
     *
     * @param  array{serviceId:string,window:string,uptimePct:int|float,totalChecks:int,upChecks:int,avgLatencyMs:int|float}  $data
     * @return array<string,mixed>
     */
    public function recordUptimeWindow(array $data): array
    {
        $result = $this->database->getStore()->create(self::UPTIME_WINDOWS_TABLE, [
            'serviceId' => $data['serviceId'],
            'window' => $data['window'],
            'uptimePct' => (float) $data['uptimePct'],
            'totalChecks' => $data['totalChecks'],
            'upChecks' => $data['upChecks'],
            'avgLatencyMs' => (float) $data['avgLatencyMs'],
        ]);
        /** @var array<string,mixed> $row */
        $row = $result['data'];

        return self::normalizeUptimeWindow($row);
    }

    /**
     * Dispatch an HTTP request against the status page routes.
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

        if ($cleanPath === '/status' && $upper === 'GET') {
            return $this->handleGetStatus();
        }
        if ($cleanPath === '/status/services' && $upper === 'GET') {
            return $this->handleListServices();
        }
        if ($cleanPath === '/status/services' && $upper === 'POST') {
            return $this->handleCreateService($body, $session);
        }
        if (preg_match('#^/status/services/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->handleGetService($m[1]),
                'PATCH' => $this->handleUpdateService($m[1], $body, $session),
                'DELETE' => $this->handleDeleteService($m[1], $session),
                default => $this->error(404, 'status.error.serviceNotFound', 'Service not found'),
            };
        }
        if ($cleanPath === '/status/incidents' && $upper === 'GET') {
            return $this->handleListIncidents($query);
        }
        if ($cleanPath === '/status/incidents' && $upper === 'POST') {
            return $this->handleCreateIncident($body, $session);
        }
        if (preg_match('#^/status/incidents/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'PATCH') {
            return $this->handleUpdateIncident($m[1], $body, $session);
        }
        if ($cleanPath === '/status/uptime' && $upper === 'GET') {
            return $this->handleGetUptime($query);
        }

        return $this->error(404, 'status.error.notFound', 'Not found');
    }

    /** @return array{status:int,body:array<string,mixed>} */
    private function handleGetStatus(): array
    {
        try {
            $store = $this->database->getStore();
            $enabledValue = $this->isPgsql() ? true : 1;
            $services = $store->findMany(self::SERVICES_TABLE, [
                'where' => [['field' => 'enabled', 'operator' => '=', 'value' => $enabledValue]],
                'orderBy' => [['field' => 'name', 'direction' => 'asc']],
            ]);

            $serviceStatuses = [];
            foreach ($services as $service) {
                $checks = $store->findMany(self::CHECKS_TABLE, [
                    'where' => [['field' => 'serviceId', 'operator' => '=', 'value' => $service['id']]],
                    'orderBy' => [['field' => 'checkedAt', 'direction' => 'desc']],
                    'limit' => 1,
                ]);
                $latest = $checks[0] ?? null;
                $serviceStatuses[] = [
                    'id' => (string) $service['id'],
                    'name' => (string) $service['name'],
                    'status' => $latest !== null ? (string) $latest['status'] : 'unknown',
                    'latencyMs' => $latest !== null && isset($latest['latencyMs']) ? (int) $latest['latencyMs'] : null,
                ];
            }

            $overall = 'operational';
            foreach ($serviceStatuses as $s) {
                if ($s['status'] === 'down') {
                    $overall = 'down';
                    break;
                }
                if ($s['status'] === 'degraded') {
                    $overall = 'degraded';
                }
            }

            return [
                'status' => 200,
                'body' => [
                    'status' => $overall,
                    'services' => $serviceStatuses,
                    'checkedAt' => self::isoNow(),
                ],
            ];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get status', ['error' => $error]);

            return $this->error(500, 'status.error.getStatusFailed', 'Failed to get status');
        }
    }

    /** @return array{status:int,body:mixed} */
    private function handleListServices(): array
    {
        try {
            $store = $this->database->getStore();
            $services = $store->findMany(self::SERVICES_TABLE, [
                'orderBy' => [['field' => 'name', 'direction' => 'asc']],
            ]);

            $results = [];
            foreach ($services as $service) {
                $checks = $store->findMany(self::CHECKS_TABLE, [
                    'where' => [['field' => 'serviceId', 'operator' => '=', 'value' => $service['id']]],
                    'orderBy' => [['field' => 'checkedAt', 'direction' => 'desc']],
                    'limit' => 1,
                ]);
                $norm = self::normalizeService($service);
                $norm['latestCheck'] = isset($checks[0]) ? self::normalizeCheck($checks[0]) : null;
                $results[] = $norm;
            }

            return ['status' => 200, 'body' => $results];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list services', ['error' => $error]);

            return $this->error(500, 'status.error.listServicesFailed', 'Failed to list services');
        }
    }

    /** @return array{status:int,body:array<string,mixed>} */
    private function handleGetService(string $id): array
    {
        try {
            $store = $this->database->getStore();
            $service = $store->findById(self::SERVICES_TABLE, $id);
            if ($service === null) {
                return $this->error(404, 'status.error.serviceNotFound', 'Service not found');
            }
            $checks = $store->findMany(self::CHECKS_TABLE, [
                'where' => [['field' => 'serviceId', 'operator' => '=', 'value' => $id]],
                'orderBy' => [['field' => 'checkedAt', 'direction' => 'desc']],
                'limit' => 50,
            ]);
            $norm = self::normalizeService($service);
            $norm['recentChecks'] = array_map(self::normalizeCheck(...), $checks);

            return ['status' => 200, 'body' => ['props' => $norm]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get service', ['id' => $id, 'error' => $error]);

            return $this->error(500, 'status.error.getServiceFailed', 'Failed to get service');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreateService(array $body, ?array $session): array
    {
        $authError = $this->requireAdminGate($session);
        if ($authError !== null) {
            return $authError;
        }

        $validated = self::validateServicePayload($body, true);
        if ($validated['error'] !== null) {
            return ['status' => 400, 'body' => ['error' => $validated['error'], 'errorKey' => 'status.error.validationFailed']];
        }

        try {
            $data = $validated['data'];
            if (! $this->isPgsql() && array_key_exists('enabled', $data)) {
                $data['enabled'] = $data['enabled'] ? 1 : 0;
            }
            $result = $this->database->getStore()->create(self::SERVICES_TABLE, $data);
            /** @var array<string,mixed> $row */
            $row = $result['data'];

            return ['status' => 201, 'body' => ['props' => self::normalizeService($row)]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create service', ['error' => $error]);

            return $this->error(500, 'status.error.createServiceFailed', 'Failed to create service');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUpdateService(string $id, array $body, ?array $session): array
    {
        $authError = $this->requireAdminGate($session);
        if ($authError !== null) {
            return $authError;
        }

        try {
            $store = $this->database->getStore();
            $existing = $store->findById(self::SERVICES_TABLE, $id);
            if ($existing === null) {
                return $this->error(404, 'status.error.serviceNotFound', 'Service not found');
            }

            $validated = self::validateServicePayload($body, false);
            if ($validated['error'] !== null) {
                return ['status' => 400, 'body' => ['error' => $validated['error'], 'errorKey' => 'status.error.validationFailed']];
            }

            $data = $validated['data'];
            if (! $this->isPgsql() && array_key_exists('enabled', $data)) {
                $data['enabled'] = $data['enabled'] ? 1 : 0;
            }
            $data['updatedAt'] = self::isoNow();

            $result = $store->updateById(self::SERVICES_TABLE, $id, $data);
            /** @var array<string,mixed> $row */
            $row = $result['data'];

            return ['status' => 200, 'body' => ['props' => self::normalizeService($row)]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update service', ['id' => $id, 'error' => $error]);

            return $this->error(500, 'status.error.updateServiceFailed', 'Failed to update service');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleDeleteService(string $id, ?array $session): array
    {
        $authError = $this->requireAdminGate($session);
        if ($authError !== null) {
            return $authError;
        }

        try {
            $store = $this->database->getStore();
            $existing = $store->findById(self::SERVICES_TABLE, $id);
            if ($existing === null) {
                return $this->error(404, 'status.error.serviceNotFound', 'Service not found');
            }
            $store->deleteById(self::SERVICES_TABLE, $id);

            return ['status' => 200, 'body' => ['props' => ['id' => $id]]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete service', ['id' => $id, 'error' => $error]);

            return $this->error(500, 'status.error.deleteServiceFailed', 'Failed to delete service');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    private function handleListIncidents(array $query): array
    {
        try {
            $where = [];
            if (isset($query['status']) && is_string($query['status']) && $query['status'] !== '') {
                $where[] = ['field' => 'status', 'operator' => '=', 'value' => $query['status']];
            }
            $rawLimit = $query['limit'] ?? null;
            $parsedLimit = is_numeric($rawLimit) ? (int) $rawLimit : 0;
            $limit = min(max($parsedLimit > 0 ? $parsedLimit : 50, 1), 1000);
            $rawOffset = $query['offset'] ?? null;
            $offset = max(is_numeric($rawOffset) ? (int) $rawOffset : 0, 0);

            $opts = [
                'orderBy' => [['field' => 'startedAt', 'direction' => 'desc']],
                'limit' => $limit,
                'offset' => $offset,
            ];
            if ($where !== []) {
                $opts['where'] = $where;
            }
            $incidents = $this->database->getStore()->findMany(self::INCIDENTS_TABLE, $opts);

            return ['status' => 200, 'body' => array_map(self::normalizeIncident(...), $incidents)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list incidents', ['error' => $error]);

            return $this->error(500, 'status.error.listIncidentsFailed', 'Failed to list incidents');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreateIncident(array $body, ?array $session): array
    {
        $authError = $this->requireAdminGate($session);
        if ($authError !== null) {
            return $authError;
        }

        $validated = self::validateCreateIncident($body);
        if ($validated['error'] !== null) {
            return ['status' => 400, 'body' => ['error' => $validated['error'], 'errorKey' => 'status.error.validationFailed']];
        }

        try {
            $store = $this->database->getStore();
            $data = $validated['data'];
            if ($store->findById(self::SERVICES_TABLE, (string) $data['serviceId']) === null) {
                return $this->error(404, 'status.error.serviceNotFound', 'Service not found');
            }
            if (! $this->isPgsql() && array_key_exists('autoDetected', $data)) {
                $data['autoDetected'] = $data['autoDetected'] ? 1 : 0;
            }
            $result = $store->create(self::INCIDENTS_TABLE, $data);
            /** @var array<string,mixed> $row */
            $row = $result['data'];

            return ['status' => 201, 'body' => ['props' => self::normalizeIncident($row)]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create incident', ['error' => $error]);

            return $this->error(500, 'status.error.createIncidentFailed', 'Failed to create incident');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUpdateIncident(string $id, array $body, ?array $session): array
    {
        $authError = $this->requireAdminGate($session);
        if ($authError !== null) {
            return $authError;
        }

        try {
            $store = $this->database->getStore();
            $existing = $store->findById(self::INCIDENTS_TABLE, $id);
            if ($existing === null) {
                return $this->error(404, 'status.error.incidentNotFound', 'Incident not found');
            }

            $validated = self::validateUpdateIncident($body);
            if ($validated['error'] !== null) {
                return ['status' => 400, 'body' => ['error' => $validated['error'], 'errorKey' => 'status.error.validationFailed']];
            }

            $data = $validated['data'];
            $data['updatedAt'] = self::isoNow();

            $result = $store->updateById(self::INCIDENTS_TABLE, $id, $data);
            /** @var array<string,mixed> $row */
            $row = $result['data'];

            return ['status' => 200, 'body' => ['props' => self::normalizeIncident($row)]];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update incident', ['id' => $id, 'error' => $error]);

            return $this->error(500, 'status.error.updateIncidentFailed', 'Failed to update incident');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @return array{status:int,body:mixed}
     */
    private function handleGetUptime(array $query): array
    {
        try {
            $opts = ['orderBy' => [['field' => 'serviceId', 'direction' => 'asc']]];
            if (isset($query['serviceId']) && is_string($query['serviceId']) && $query['serviceId'] !== '') {
                $opts['where'] = [['field' => 'serviceId', 'operator' => '=', 'value' => $query['serviceId']]];
            }
            $windows = $this->database->getStore()->findMany(self::UPTIME_WINDOWS_TABLE, $opts);

            return ['status' => 200, 'body' => array_map(self::normalizeUptimeWindow(...), $windows)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to get uptime', ['error' => $error]);

            return $this->error(500, 'status.error.getUptimeFailed', 'Failed to get uptime');
        }
    }

    /**
     * Enforce `requireAdmin` + `isStatusAdmin`: 401 when unauthenticated,
     * 403 when authenticated without admin permission.
     *
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array{error:string,errorKey:string}}|null
     */
    private function requireAdminGate(?array $session): ?array
    {
        if (self::sessionUserId($session) === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }
        if (! self::isStatusAdmin($session)) {
            return $this->error(403, 'status.error.forbidden', 'Permission required to manage the status page');
        }

        return null;
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,error:?string}
     */
    private static function validateServicePayload(array $body, bool $isCreate): array
    {
        $data = [];
        if ($isCreate || array_key_exists('name', $body)) {
            if (! isset($body['name']) || ! is_string($body['name'])) {
                return ['data' => [], 'error' => 'name: Expected string'];
            }
            $data['name'] = $body['name'];
        }
        if ($isCreate || array_key_exists('url', $body)) {
            if (! isset($body['url']) || ! is_string($body['url']) || ! self::isValidServiceUrl($body['url'])) {
                return ['data' => [], 'error' => 'url: A monitored service must have an HTTP or HTTPS URL'];
            }
            $data['url'] = $body['url'];
        }
        if (array_key_exists('method', $body)) {
            if (! is_string($body['method']) || ! in_array($body['method'], self::SERVICE_METHODS, true)) {
                return ['data' => [], 'error' => 'method: Invalid enum value'];
            }
            $data['method'] = $body['method'];
        } elseif ($isCreate) {
            $data['method'] = 'GET';
        }
        foreach (['expectedStatus' => 200, 'timeoutMs' => 10000, 'intervalMs' => 60000] as $field => $default) {
            if (array_key_exists($field, $body)) {
                if (! is_int($body[$field])) {
                    return ['data' => [], 'error' => "{$field}: Expected integer"];
                }
                $data[$field] = $body[$field];
            } elseif ($isCreate) {
                $data[$field] = $default;
            }
        }
        if (array_key_exists('groupName', $body)) {
            if (! is_string($body['groupName'])) {
                return ['data' => [], 'error' => 'groupName: Expected string'];
            }
            $data['groupName'] = $body['groupName'];
        }
        if (array_key_exists('enabled', $body)) {
            if (! is_bool($body['enabled'])) {
                return ['data' => [], 'error' => 'enabled: Expected boolean'];
            }
            $data['enabled'] = $body['enabled'];
        } elseif ($isCreate) {
            $data['enabled'] = true;
        }

        return ['data' => $data, 'error' => null];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,error:?string}
     */
    private static function validateCreateIncident(array $body): array
    {
        if (! isset($body['serviceId']) || ! is_string($body['serviceId']) || ! Uuid::isValid($body['serviceId'])) {
            return ['data' => [], 'error' => 'serviceId: Invalid uuid'];
        }
        if (! isset($body['title']) || ! is_string($body['title'])) {
            return ['data' => [], 'error' => 'title: Expected string'];
        }
        if (! isset($body['severity']) || ! is_string($body['severity']) || ! in_array($body['severity'], self::INCIDENT_SEVERITIES, true)) {
            return ['data' => [], 'error' => 'severity: Invalid enum value'];
        }
        if (! isset($body['status']) || ! is_string($body['status']) || ! in_array($body['status'], self::INCIDENT_STATUSES, true)) {
            return ['data' => [], 'error' => 'status: Invalid enum value'];
        }
        if (! isset($body['startedAt']) || ! is_string($body['startedAt']) || ! self::isValidDatetime($body['startedAt'])) {
            return ['data' => [], 'error' => 'startedAt: Invalid datetime'];
        }

        $data = [
            'serviceId' => $body['serviceId'],
            'title' => $body['title'],
            'severity' => $body['severity'],
            'status' => $body['status'],
            'startedAt' => $body['startedAt'],
            'autoDetected' => false,
        ];
        if (array_key_exists('description', $body)) {
            if (! is_string($body['description'])) {
                return ['data' => [], 'error' => 'description: Expected string'];
            }
            $data['description'] = $body['description'];
        }
        if (array_key_exists('autoDetected', $body)) {
            if (! is_bool($body['autoDetected'])) {
                return ['data' => [], 'error' => 'autoDetected: Expected boolean'];
            }
            $data['autoDetected'] = $body['autoDetected'];
        }

        return ['data' => $data, 'error' => null];
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,error:?string}
     */
    private static function validateUpdateIncident(array $body): array
    {
        $data = [];
        if (array_key_exists('title', $body)) {
            if (! is_string($body['title'])) {
                return ['data' => [], 'error' => 'title: Expected string'];
            }
            $data['title'] = $body['title'];
        }
        if (array_key_exists('description', $body)) {
            if (! is_string($body['description'])) {
                return ['data' => [], 'error' => 'description: Expected string'];
            }
            $data['description'] = $body['description'];
        }
        if (array_key_exists('severity', $body)) {
            if (! is_string($body['severity']) || ! in_array($body['severity'], self::INCIDENT_SEVERITIES, true)) {
                return ['data' => [], 'error' => 'severity: Invalid enum value'];
            }
            $data['severity'] = $body['severity'];
        }
        if (array_key_exists('status', $body)) {
            if (! is_string($body['status']) || ! in_array($body['status'], self::INCIDENT_STATUSES, true)) {
                return ['data' => [], 'error' => 'status: Invalid enum value'];
            }
            $data['status'] = $body['status'];
        }
        if (array_key_exists('resolvedAt', $body)) {
            if (! is_string($body['resolvedAt']) || ! self::isValidDatetime($body['resolvedAt'])) {
                return ['data' => [], 'error' => 'resolvedAt: Invalid datetime'];
            }
            $data['resolvedAt'] = $body['resolvedAt'];
        }

        return ['data' => $data, 'error' => null];
    }

    public static function isValidServiceUrl(string $value): bool
    {
        if (filter_var($value, FILTER_VALIDATE_URL) === false) {
            return false;
        }
        $parts = parse_url($value);
        if (! is_array($parts)) {
            return false;
        }
        $scheme = strtolower((string) ($parts['scheme'] ?? ''));
        if (! in_array($scheme, ['http', 'https'], true)) {
            return false;
        }
        if (isset($parts['user']) || isset($parts['pass'])) {
            return false;
        }

        return isset($parts['host']) && $parts['host'] !== '';
    }

    private static function isValidDatetime(string $value): bool
    {
        if (preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/', $value) !== 1) {
            return false;
        }
        try {
            new DateTimeImmutable($value);

            return true;
        } catch (Throwable) {
            return false;
        }
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeService(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
            'name' => (string) $row['name'],
            'url' => (string) $row['url'],
            'method' => (string) $row['method'],
            'expectedStatus' => (int) $row['expectedStatus'],
            'timeoutMs' => (int) $row['timeoutMs'],
            'intervalMs' => (int) $row['intervalMs'],
            'groupName' => isset($row['groupName']) ? (string) $row['groupName'] : null,
            'enabled' => (bool) $row['enabled'],
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeCheck(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'serviceId' => (string) $row['serviceId'],
            'status' => (string) $row['status'],
            'httpStatus' => isset($row['httpStatus']) ? (int) $row['httpStatus'] : null,
            'latencyMs' => isset($row['latencyMs']) ? (int) $row['latencyMs'] : null,
            'error' => isset($row['error']) ? (string) $row['error'] : null,
            'checkedAt' => (string) $row['checkedAt'],
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeIncident(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
            'serviceId' => (string) $row['serviceId'],
            'title' => (string) $row['title'],
            'description' => isset($row['description']) ? (string) $row['description'] : null,
            'severity' => (string) $row['severity'],
            'status' => (string) $row['status'],
            'autoDetected' => (bool) $row['autoDetected'],
            'startedAt' => (string) $row['startedAt'],
            'resolvedAt' => isset($row['resolvedAt']) ? (string) $row['resolvedAt'] : null,
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeUptimeWindow(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'serviceId' => (string) $row['serviceId'],
            'window' => (string) $row['window'],
            'uptimePct' => self::toJsonNumber($row['uptimePct']),
            'totalChecks' => (int) $row['totalChecks'],
            'upChecks' => (int) $row['upChecks'],
            'avgLatencyMs' => self::toJsonNumber($row['avgLatencyMs']),
        ];
    }

    private static function toJsonNumber(mixed $value): int|float
    {
        $f = (float) $value;

        return floor($f) === $f && abs($f) <= (float) PHP_INT_MAX ? (int) $f : $f;
    }

    private function isPgsql(): bool
    {
        return $this->database->hasPool() && $this->database->getPool()->getDriverName() === 'pgsql';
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

    /** @param array<string,mixed>|null $session */
    private static function sessionUserId(?array $session): ?string
    {
        $id = $session['userId'] ?? null;

        return is_string($id) && $id !== '' ? $id : null;
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }
}
