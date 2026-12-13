<?php

declare(strict_types=1);

namespace Molecule\Resources;

use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use RuntimeException;
use Throwable;

/**
 * Reusable, versioned resource template library with `{{variable}}`
 * placeholder substitution and viewer-scoped public/private visibility
 * (`@molecule/api-resource-template`).
 */
final class TemplateResource
{
    public const string TABLE = 'resource-templates';

    private const int MAX_LIST_LIMIT = 500;

    private const string PLACEHOLDER_RE = '/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/';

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
        $ts = $driver === 'pgsql' ? 'TIMESTAMPTZ' : 'TEXT';
        $json = $driver === 'pgsql' ? 'JSONB' : 'TEXT';
        $jsonArr = $driver === 'pgsql' ? "JSONB NOT NULL DEFAULT '[]'::jsonb" : "TEXT NOT NULL DEFAULT '[]'";
        $boolFalse = $driver === 'pgsql' ? 'BOOLEAN NOT NULL DEFAULT FALSE' : 'INTEGER NOT NULL DEFAULT 0';

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "resource-templates" (
              "id" {$uuid},
              "resourceType" VARCHAR(255) NOT NULL,
              "slug" VARCHAR(255) NOT NULL,
              "name" VARCHAR(255) NOT NULL,
              "description" TEXT,
              "snapshot" {$json} NOT NULL,
              "variables" {$jsonArr},
              "tags" {$jsonArr},
              "version" INTEGER NOT NULL DEFAULT 1 CHECK ("version" >= 1),
              "isPublic" {$boolFalse},
              "createdBy" TEXT,
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now},
              UNIQUE ("resourceType", "slug")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_resource_templates_creator" ON "resource-templates" ("createdBy")',
            'CREATE INDEX IF NOT EXISTS "idx_resource_templates_public" ON "resource-templates" ("isPublic")',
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

    /** @param array<string,mixed> $template */
    public static function canViewTemplate(array $template, ?string $userId): bool
    {
        if (($template['isPublic'] ?? false) === true) {
            return true;
        }
        if ($userId === null || $userId === '') {
            return false;
        }

        return ($template['createdBy'] ?? null) === $userId;
    }

    /** @param array<string,mixed> $template */
    public static function canEditTemplate(array $template, ?string $userId): bool
    {
        if ($userId === null || $userId === '') {
            return false;
        }

        return ($template['createdBy'] ?? null) === $userId;
    }

    /**
     * Substitute `{{name}}` placeholders inside a string.
     *
     * @param  array<string,string|int|float|bool|null>  $variables
     * @param  list<string>  $missing
     */
    public static function substituteString(string $input, array $variables, array &$missing = []): string
    {
        $result = preg_replace_callback(
            self::PLACEHOLDER_RE,
            static function (array $matches) use ($variables, &$missing): string {
                $name = $matches[1];
                if (! array_key_exists($name, $variables)) {
                    if (! in_array($name, $missing, true)) {
                        $missing[] = $name;
                    }

                    return $matches[0];
                }
                $value = $variables[$name];
                if ($value === null) {
                    return '';
                }
                if (is_bool($value)) {
                    return $value ? 'true' : 'false';
                }

                return (string) $value;
            },
            $input,
        );

        return $result ?? $input;
    }

    /**
     * Recursively substitute placeholders inside string leaves of a JSON value.
     *
     * @param  array<string,string|int|float|bool|null>  $variables
     * @param  list<string>  $missing
     */
    public static function substitute(mixed $value, array $variables, array &$missing = []): mixed
    {
        if (is_string($value)) {
            return self::substituteString($value, $variables, $missing);
        }
        if (is_array($value)) {
            $out = [];
            foreach ($value as $k => $item) {
                $out[$k] = self::substitute($item, $variables, $missing);
            }

            return $out;
        }

        return $value;
    }

    /**
     * Merge declared defaults with caller-supplied overrides.
     *
     * @param  list<array<string,mixed>>  $declared
     * @param  array<string,string|int|float|bool|null>  $supplied
     * @return array<string,string|int|float|bool|null>
     */
    public static function mergeVariableValues(array $declared, array $supplied = []): array
    {
        $merged = [];
        foreach ($declared as $decl) {
            if (array_key_exists('defaultValue', $decl) && is_string($decl['name'] ?? null)) {
                /** @var string|int|float|bool|null $def */
                $def = $decl['defaultValue'];
                $merged[$decl['name']] = $def;
            }
        }
        foreach ($supplied as $key => $val) {
            $merged[$key] = $val;
        }

        return $merged;
    }

    /**
     * Resolve a template snapshot against variable values.
     *
     * @param  array<string,mixed>  $template
     * @param  array<string,string|int|float|bool|null>  $variables
     * @return array{payload:mixed,resolvedVariables:array<string,string|int|float|bool|null>,missingVariables:list<string>}
     */
    public static function instantiateTemplate(array $template, array $variables = []): array
    {
        /** @var list<array<string,mixed>> $declared */
        $declared = is_array($template['variables'] ?? null) ? $template['variables'] : [];
        $resolvedVariables = self::mergeVariableValues($declared, $variables);
        /** @var list<string> $missing */
        $missing = [];
        $payload = self::substitute($template['snapshot'] ?? null, $resolvedVariables, $missing);

        foreach ($declared as $decl) {
            $name = is_string($decl['name'] ?? null) ? $decl['name'] : '';
            if (
                $name !== ''
                && ($decl['required'] ?? false) === true
                && (! array_key_exists($name, $resolvedVariables) || $resolvedVariables[$name] === null)
                && ! in_array($name, $missing, true)
            ) {
                $missing[] = $name;
            }
        }

        return [
            'payload' => $payload,
            'resolvedVariables' => $resolvedVariables,
            'missingVariables' => $missing,
        ];
    }

    /**
     * Create a new template entry. Throws RuntimeException('conflict') on duplicate `(resourceType, slug)`.
     *
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public function createTemplate(array $input): array
    {
        $store = $this->database->getStore();
        $existing = $store->findOne(self::TABLE, [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $input['resourceType']],
            ['field' => 'slug', 'operator' => '=', 'value' => $input['slug']],
        ]);
        if ($existing !== null) {
            throw new RuntimeException('conflict', 409);
        }

        $isPublic = (bool) ($input['isPublic'] ?? false);
        $result = $store->create(self::TABLE, [
            'resourceType' => $input['resourceType'],
            'slug' => $input['slug'],
            'name' => $input['name'],
            'description' => $input['description'] ?? null,
            'snapshot' => json_encode($input['snapshot'] ?? null, JSON_THROW_ON_ERROR),
            'variables' => json_encode($input['variables'] ?? [], JSON_THROW_ON_ERROR),
            'tags' => json_encode($input['tags'] ?? [], JSON_THROW_ON_ERROR),
            'version' => 1,
            'isPublic' => $this->isPgsql() ? $isPublic : ($isPublic ? 1 : 0),
            'createdBy' => $input['createdBy'] ?? null,
        ]);
        /** @var array<string,mixed> $row */
        $row = $result['data'];

        return self::normalizeRow($row);
    }

    /**
     * Update a template by ID, incrementing `version` when any field changes.
     *
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public function updateTemplate(string $id, array $patch): ?array
    {
        $store = $this->database->getStore();
        $existing = $store->findOne(self::TABLE, [['field' => 'id', 'operator' => '=', 'value' => $id]]);
        if ($existing === null) {
            return null;
        }
        $norm = self::normalizeRow($existing);

        $next = [];
        if (array_key_exists('name', $patch)) {
            $next['name'] = $patch['name'];
        }
        if (array_key_exists('description', $patch)) {
            $next['description'] = $patch['description'];
        }
        if (array_key_exists('snapshot', $patch)) {
            $next['snapshot'] = json_encode($patch['snapshot'], JSON_THROW_ON_ERROR);
        }
        if (array_key_exists('variables', $patch)) {
            $next['variables'] = json_encode($patch['variables'], JSON_THROW_ON_ERROR);
        }
        if (array_key_exists('tags', $patch)) {
            $next['tags'] = json_encode($patch['tags'], JSON_THROW_ON_ERROR);
        }
        if (array_key_exists('isPublic', $patch)) {
            $val = (bool) $patch['isPublic'];
            $next['isPublic'] = $this->isPgsql() ? $val : ($val ? 1 : 0);
        }

        if ($next === []) {
            return $norm;
        }

        $next['version'] = ((int) $norm['version']) + 1;
        $next['updatedAt'] = self::isoNow();

        $updated = $store->updateById(self::TABLE, $id, $next);

        return is_array($updated['data'] ?? null) ? self::normalizeRow($updated['data']) : null;
    }

    /** @return array<string,mixed>|null */
    public function getTemplate(string $id): ?array
    {
        $row = $this->database->getStore()->findOne(self::TABLE, [
            ['field' => 'id', 'operator' => '=', 'value' => $id],
        ]);

        return $row !== null ? self::normalizeRow($row) : null;
    }

    /** @return array<string,mixed>|null */
    public function getTemplateBySlug(string $resourceType, string $slug): ?array
    {
        $row = $this->database->getStore()->findOne(self::TABLE, [
            ['field' => 'resourceType', 'operator' => '=', 'value' => $resourceType],
            ['field' => 'slug', 'operator' => '=', 'value' => $slug],
        ]);

        return $row !== null ? self::normalizeRow($row) : null;
    }

    /**
     * List templates visible to `viewerId` (public + viewer's own private).
     *
     * @param  array{viewerId?:?string,resourceType?:?string,publicOnly?:bool,createdBy?:?string,tags?:list<string>,limit?:int,offset?:int}  $query
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function listTemplates(array $query = []): array
    {
        $limit = min(self::MAX_LIST_LIMIT, max(1, $query['limit'] ?? 50));
        $offset = $query['offset'] ?? 0;
        $viewerId = $query['viewerId'] ?? null;

        $baseWhere = [];
        if (isset($query['resourceType']) && $query['resourceType'] !== '') {
            $baseWhere[] = ['field' => 'resourceType', 'operator' => '=', 'value' => $query['resourceType']];
        }
        if (isset($query['createdBy']) && $query['createdBy'] !== '') {
            $baseWhere[] = ['field' => 'createdBy', 'operator' => '=', 'value' => $query['createdBy']];
        }

        $publicValue = $this->isPgsql() ? true : 1;
        $publicWhere = [...$baseWhere, ['field' => 'isPublic', 'operator' => '=', 'value' => $publicValue]];

        $publicOnly = $query['publicOnly'] ?? false;
        $createdBy = $query['createdBy'] ?? null;
        $includeOwn = ! $publicOnly
            && is_string($viewerId) && $viewerId !== ''
            && ($createdBy === null || $createdBy === '' || $createdBy === $viewerId);

        $fetchLimit = max($limit + $offset, 200);
        $store = $this->database->getStore();

        $sets = [
            $store->findMany(self::TABLE, [
                'where' => $publicWhere,
                'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
                'limit' => $fetchLimit,
                'offset' => 0,
            ]),
        ];
        if ($includeOwn) {
            $ownWhere = [...$baseWhere, ['field' => 'createdBy', 'operator' => '=', 'value' => $viewerId]];
            $sets[] = $store->findMany(self::TABLE, [
                'where' => $ownWhere,
                'orderBy' => [['field' => 'createdAt', 'direction' => 'desc']],
                'limit' => $fetchLimit,
                'offset' => 0,
            ]);
        }

        /** @var array<string,array<string,mixed>> $byId */
        $byId = [];
        foreach ($sets as $rows) {
            foreach ($rows as $row) {
                $norm = self::normalizeRow($row);
                $byId[(string) $norm['id']] = $norm;
            }
        }
        $merged = array_values($byId);

        if (isset($query['tags']) && $query['tags'] !== []) {
            $tagSet = array_flip($query['tags']);
            $merged = array_values(array_filter($merged, static function (array $row) use ($tagSet): bool {
                if (! is_array($row['tags'] ?? null)) {
                    return false;
                }
                foreach ($row['tags'] as $t) {
                    if (is_string($t) && isset($tagSet[$t])) {
                        return true;
                    }
                }

                return false;
            }));
        }

        usort($merged, static function (array $a, array $b): int {
            $ca = (string) $a['createdAt'];
            $cb = (string) $b['createdAt'];

            return $ca < $cb ? 1 : ($ca > $cb ? -1 : 0);
        });

        return [
            'data' => array_slice($merged, $offset, $limit),
            'total' => count($merged),
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    public function deleteTemplate(string $id): bool
    {
        $result = $this->database->getStore()->deleteMany(self::TABLE, [
            ['field' => 'id', 'operator' => '=', 'value' => $id],
        ]);

        return $result['affected'] > 0;
    }

    /**
     * @param  array<string,string|int|float|bool|null>  $variables
     * @return array{payload:mixed,resolvedVariables:array<string,string|int|float|bool|null>,missingVariables:list<string>}|null
     */
    public function instantiateById(string $id, array $variables = []): ?array
    {
        $tpl = $this->getTemplate($id);
        if ($tpl === null) {
            return null;
        }

        return self::instantiateTemplate($tpl, $variables);
    }

    /**
     * Dispatch an HTTP request against the resource-template routes.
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

        if ($cleanPath === '/resource-templates' && $upper === 'POST') {
            return $this->handleCreate($body, $session);
        }
        if ($cleanPath === '/resource-templates' && $upper === 'GET') {
            return $this->handleList($query, $session);
        }
        if (preg_match('#^/resource-templates/([^/]+)/instantiate$#', $cleanPath, $m) === 1 && $upper === 'POST') {
            return $this->handleInstantiate($m[1], $body, $session);
        }
        if (preg_match('#^/resource-templates/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->handleRead($m[1], $session),
                'PATCH' => $this->handleUpdate($m[1], $body, $session),
                'DELETE' => $this->handleDelete($m[1], $session),
                default => $this->error(404, 'template.error.notFound', 'Template not found'),
            };
        }

        return $this->error(404, 'template.error.notFound', 'Template not found');
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleCreate(array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $validated = self::validateTemplatePayload($body, true);
        if ($validated['error'] !== null) {
            return ['status' => 400, 'body' => ['error' => $validated['error'], 'errorKey' => 'template.error.validationFailed']];
        }

        try {
            $tpl = $this->createTemplate([...$validated['data'], 'createdBy' => $userId]);

            return ['status' => 201, 'body' => $tpl];
        } catch (RuntimeException $error) {
            if ($error->getMessage() === 'conflict') {
                return $this->error(409, 'template.error.conflict', 'Template with that slug already exists');
            }
            $this->bonds->getLogger()->error('Failed to create template', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'template.error.createFailed', 'Failed to create template');
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create template', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'template.error.createFailed', 'Failed to create template');
        }
    }

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleList(array $query, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $resourceType = isset($query['resourceType']) && is_string($query['resourceType']) ? $query['resourceType'] : null;
        $publicOnly = ($query['publicOnly'] ?? null) === 'true' || ($query['publicOnly'] ?? null) === '1' || ($query['publicOnly'] ?? null) === true;
        $createdBy = isset($query['createdBy']) && is_string($query['createdBy']) ? $query['createdBy'] : null;

        /** @var list<string> $tags */
        $tags = [];
        if (isset($query['tags'])) {
            if (is_array($query['tags'])) {
                foreach ($query['tags'] as $t) {
                    if (is_string($t) && $t !== '') {
                        $tags[] = $t;
                    }
                }
            } elseif (is_string($query['tags']) && $query['tags'] !== '') {
                foreach (explode(',', $query['tags']) as $part) {
                    $trimmed = trim($part);
                    if ($trimmed !== '') {
                        $tags[] = $trimmed;
                    }
                }
            }
        }

        $rawLimit = $query['limit'] ?? null;
        $parsedLimit = is_numeric($rawLimit) ? (int) $rawLimit : 0;
        $limit = min(self::MAX_LIST_LIMIT, max(1, $parsedLimit > 0 ? $parsedLimit : 50));
        $rawOffset = $query['offset'] ?? null;
        $offset = is_numeric($rawOffset) ? (int) $rawOffset : 0;

        try {
            $opts = [
                'viewerId' => $userId,
                'publicOnly' => $publicOnly,
                'limit' => $limit,
                'offset' => $offset,
            ];
            if ($resourceType !== null) {
                $opts['resourceType'] = $resourceType;
            }
            if ($createdBy !== null) {
                $opts['createdBy'] = $createdBy;
            }
            if ($tags !== []) {
                $opts['tags'] = $tags;
            }

            return ['status' => 200, 'body' => $this->listTemplates($opts)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list templates', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'template.error.listFailed', 'Failed to list templates');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleRead(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $tpl = $this->getTemplate($id);
            if ($tpl === null || ! self::canViewTemplate($tpl, $userId)) {
                return $this->error(404, 'template.error.notFound', 'Template not found');
            }

            return ['status' => 200, 'body' => $tpl];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read template', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'template.error.readFailed', 'Failed to read template');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUpdate(string $id, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $validated = self::validateTemplatePayload($body, false);
        if ($validated['error'] !== null) {
            return ['status' => 400, 'body' => ['error' => $validated['error'], 'errorKey' => 'template.error.validationFailed']];
        }

        try {
            $existing = $this->getTemplate($id);
            if ($existing === null) {
                return $this->error(404, 'template.error.notFound', 'Template not found');
            }
            if (! self::canEditTemplate($existing, $userId)) {
                return $this->error(403, 'template.error.forbidden', 'You do not have permission to modify this template');
            }
            $updated = $this->updateTemplate($id, $validated['data']);
            if ($updated === null) {
                return $this->error(404, 'template.error.notFound', 'Template not found');
            }

            return ['status' => 200, 'body' => $updated];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update template', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'template.error.updateFailed', 'Failed to update template');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleDelete(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $existing = $this->getTemplate($id);
            if ($existing === null) {
                return $this->error(404, 'template.error.notFound', 'Template not found');
            }
            if (! self::canEditTemplate($existing, $userId)) {
                return $this->error(403, 'template.error.forbidden', 'You do not have permission to modify this template');
            }
            if (! $this->deleteTemplate($id)) {
                return $this->error(404, 'template.error.notFound', 'Template not found');
            }

            return ['status' => 204, 'body' => null];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete template', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'template.error.deleteFailed', 'Failed to delete template');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleInstantiate(string $id, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        /** @var array<string,string|int|float|bool|null> $vars */
        $vars = [];
        if (array_key_exists('variables', $body)) {
            if (! is_array($body['variables']) || (array_is_list($body['variables']) && $body['variables'] !== [])) {
                return ['status' => 400, 'body' => ['error' => 'variables: Expected object', 'errorKey' => 'template.error.validationFailed']];
            }
            foreach ($body['variables'] as $k => $v) {
                if (! is_string($k) || (! is_string($v) && ! is_int($v) && ! is_float($v) && ! is_bool($v) && $v !== null)) {
                    return ['status' => 400, 'body' => ['error' => "variables.{$k}: Expected primitive", 'errorKey' => 'template.error.validationFailed']];
                }
                $vars[$k] = $v;
            }
        }

        try {
            $tpl = $this->getTemplate($id);
            if ($tpl === null || ! self::canViewTemplate($tpl, $userId)) {
                return $this->error(404, 'template.error.notFound', 'Template not found');
            }

            return ['status' => 200, 'body' => self::instantiateTemplate($tpl, $vars)];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to instantiate template', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'template.error.instantiateFailed', 'Failed to instantiate template');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @return array{data:array<string,mixed>,error:?string}
     */
    private static function validateTemplatePayload(array $body, bool $isCreate): array
    {
        $data = [];
        if ($isCreate) {
            if (! isset($body['resourceType']) || ! is_string($body['resourceType']) || mb_strlen($body['resourceType']) < 1 || mb_strlen($body['resourceType']) > 255) {
                return ['data' => [], 'error' => 'resourceType: Expected string (1..255)'];
            }
            $data['resourceType'] = $body['resourceType'];

            if (! isset($body['slug']) || ! is_string($body['slug']) || mb_strlen($body['slug']) < 1 || mb_strlen($body['slug']) > 255 || preg_match('/^[a-z0-9][a-z0-9-_]*$/', $body['slug']) !== 1) {
                return ['data' => [], 'error' => 'slug: Invalid slug'];
            }
            $data['slug'] = $body['slug'];
        }

        if ($isCreate || array_key_exists('name', $body)) {
            if (! isset($body['name']) || ! is_string($body['name']) || mb_strlen($body['name']) < 1 || mb_strlen($body['name']) > 255) {
                return ['data' => [], 'error' => 'name: Expected string (1..255)'];
            }
            $data['name'] = $body['name'];
        }

        if (array_key_exists('description', $body)) {
            if ($body['description'] !== null && (! is_string($body['description']) || mb_strlen($body['description']) > 2048)) {
                return ['data' => [], 'error' => 'description: Expected string (<=2048) or null'];
            }
            $data['description'] = $body['description'];
        }

        if ($isCreate || array_key_exists('snapshot', $body)) {
            $data['snapshot'] = $body['snapshot'] ?? null;
        }

        if (array_key_exists('variables', $body)) {
            if (! is_array($body['variables']) || ! array_is_list($body['variables'])) {
                return ['data' => [], 'error' => 'variables: Expected array'];
            }
            $vars = [];
            foreach ($body['variables'] as $idx => $v) {
                if (! is_array($v) || ! isset($v['name']) || ! is_string($v['name']) || mb_strlen($v['name']) > 64 || preg_match('/^[a-zA-Z_][a-zA-Z0-9_]*$/', $v['name']) !== 1) {
                    return ['data' => [], 'error' => "variables.{$idx}.name: Invalid variable name"];
                }
                $entry = ['name' => $v['name']];
                if (array_key_exists('defaultValue', $v)) {
                    if (! is_string($v['defaultValue']) && ! is_int($v['defaultValue']) && ! is_float($v['defaultValue']) && ! is_bool($v['defaultValue']) && $v['defaultValue'] !== null) {
                        return ['data' => [], 'error' => "variables.{$idx}.defaultValue: Expected primitive or null"];
                    }
                    $entry['defaultValue'] = $v['defaultValue'];
                }
                if (array_key_exists('required', $v)) {
                    if (! is_bool($v['required'])) {
                        return ['data' => [], 'error' => "variables.{$idx}.required: Expected boolean"];
                    }
                    $entry['required'] = $v['required'];
                }
                if (array_key_exists('description', $v)) {
                    if (! is_string($v['description']) || mb_strlen($v['description']) > 512) {
                        return ['data' => [], 'error' => "variables.{$idx}.description: Expected string (<=512)"];
                    }
                    $entry['description'] = $v['description'];
                }
                $vars[] = $entry;
            }
            $data['variables'] = $vars;
        }

        if (array_key_exists('tags', $body)) {
            if (! is_array($body['tags']) || ! array_is_list($body['tags'])) {
                return ['data' => [], 'error' => 'tags: Expected array'];
            }
            foreach ($body['tags'] as $idx => $t) {
                if (! is_string($t) || mb_strlen($t) < 1 || mb_strlen($t) > 64) {
                    return ['data' => [], 'error' => "tags.{$idx}: Expected string (1..64)"];
                }
            }
            $data['tags'] = $body['tags'];
        }

        if (array_key_exists('isPublic', $body)) {
            if (! is_bool($body['isPublic'])) {
                return ['data' => [], 'error' => 'isPublic: Expected boolean'];
            }
            $data['isPublic'] = $body['isPublic'];
        }

        return ['data' => $data, 'error' => null];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeRow(array $row): array
    {
        $snapshot = $row['snapshot'] ?? null;
        if (is_string($snapshot)) {
            $decoded = json_decode($snapshot, true);
            if (json_last_error() === JSON_ERROR_NONE) {
                $snapshot = $decoded;
            }
        }
        $variables = $row['variables'] ?? [];
        if (is_string($variables)) {
            $decoded = json_decode($variables, true);
            $variables = is_array($decoded) ? $decoded : [];
        }
        $tags = $row['tags'] ?? [];
        if (is_string($tags)) {
            $decoded = json_decode($tags, true);
            $tags = is_array($decoded) ? $decoded : [];
        }

        return [
            'id' => (string) $row['id'],
            'resourceType' => (string) $row['resourceType'],
            'slug' => (string) $row['slug'],
            'name' => (string) $row['name'],
            'description' => isset($row['description']) ? (string) $row['description'] : null,
            'snapshot' => $snapshot,
            'variables' => is_array($variables) ? $variables : [],
            'tags' => is_array($tags) ? $tags : [],
            'version' => (int) $row['version'],
            'isPublic' => (bool) $row['isPublic'],
            'createdBy' => isset($row['createdBy']) ? (string) $row['createdBy'] : null,
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
        ];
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
