<?php

declare(strict_types=1);

namespace Molecule\Resources;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Database;
use Molecule\Core\I18n;
use Molecule\Utilities\Slug;
use RuntimeException;
use Throwable;

/**
 * Workspace resource with role-based membership (`member` < `admin` < `owner`),
 * escalation & last-owner guards, and email-bound single-use invites
 * (`@molecule/api-resource-workspace`).
 */
final class WorkspaceResource
{
    public const string WORKSPACES_TABLE = 'workspaces';

    public const string MEMBERS_TABLE = 'workspace_members';

    public const string INVITES_TABLE = 'workspace_invites';

    /** @var list<string> */
    public const array ROLES = ['member', 'admin', 'owner'];

    private const int DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

    private const int MAX_INVITE_TTL_MS = 3_153_600_000_000;

    private const int MAX_LIST_LIMIT = 500;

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

        return [
            <<<SQL
            CREATE TABLE IF NOT EXISTS "workspaces" (
              "id" {$uuid},
              "ownerId" TEXT NOT NULL,
              "name" VARCHAR(255) NOT NULL,
              "slug" VARCHAR(255) NOT NULL UNIQUE,
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "updatedAt" {$ts} NOT NULL DEFAULT {$now},
              "deletedAt" {$ts}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_workspaces_owner" ON "workspaces" ("ownerId")',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "workspace_members" (
              "workspaceId" TEXT NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
              "userId" TEXT NOT NULL,
              "role" VARCHAR(16) NOT NULL CHECK ("role" IN ('member', 'admin', 'owner')),
              "joinedAt" {$ts} NOT NULL DEFAULT {$now},
              PRIMARY KEY ("workspaceId", "userId")
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_workspace_members_user" ON "workspace_members" ("userId")',
            <<<SQL
            CREATE TABLE IF NOT EXISTS "workspace_invites" (
              "id" {$uuid},
              "workspaceId" TEXT NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
              "email" VARCHAR(255) NOT NULL,
              "role" VARCHAR(16) NOT NULL CHECK ("role" IN ('member', 'admin', 'owner')),
              "token" VARCHAR(128) NOT NULL UNIQUE,
              "expiresAt" {$ts} NOT NULL,
              "createdAt" {$ts} NOT NULL DEFAULT {$now},
              "acceptedAt" {$ts}
            )
            SQL,
            'CREATE INDEX IF NOT EXISTS "idx_workspace_invites_workspace" ON "workspace_invites" ("workspaceId")',
            'CREATE INDEX IF NOT EXISTS "idx_workspace_invites_email" ON "workspace_invites" ("email")',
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

    public static function slugify(string $input): string
    {
        return Slug::slugify($input, ['maxLength' => 255]);
    }

    public static function roleAtLeast(string $actual, string $required): bool
    {
        $a = array_search($actual, self::ROLES, true);
        $r = array_search($required, self::ROLES, true);

        return $a !== false && $r !== false && $a >= $r;
    }

    public static function generateInviteToken(): string
    {
        return bin2hex(random_bytes(32));
    }

    public static function assertCanGrantRole(string $callerRole, string $targetRole): void
    {
        if (! self::roleAtLeast($callerRole, $targetRole)) {
            throw new WorkspaceError('workspace.error.cannotGrantHigherRole');
        }
    }

    /**
     * @param  array{name:string,slug?:string}  $input
     * @return array<string,mixed>
     */
    public function createWorkspace(string $ownerId, array $input): array
    {
        return $this->withWorkspaceSlug(function () use ($ownerId, $input): array {
            $store = $this->database->getStore();
            if (isset($input['slug'])) {
                $slug = $input['slug'];
                $this->requireAvailableSlug($slug);
            } else {
                $slug = Slug::uniqueSlug(
                    $input['name'],
                    fn (string $candidate): bool => $store->findOne(self::WORKSPACES_TABLE, [
                        ['field' => 'slug', 'operator' => '=', 'value' => $candidate],
                    ]) !== null,
                    ['maxLength' => 255],
                );
            }

            $result = $store->create(self::WORKSPACES_TABLE, [
                'ownerId' => $ownerId,
                'name' => $input['name'],
                'slug' => $slug,
                'deletedAt' => null,
            ]);
            /** @var array<string,mixed> $workspace */
            $workspace = $result['data'];

            $now = self::isoNow();
            $store->create(self::MEMBERS_TABLE, [
                'workspaceId' => $workspace['id'],
                'userId' => $ownerId,
                'role' => 'owner',
                'joinedAt' => $now,
            ]);

            return self::normalizeWorkspace($workspace);
        });
    }

    /** @return array<string,mixed>|null */
    public function getWorkspace(string $id): ?array
    {
        $ws = $this->database->getStore()->findOne(self::WORKSPACES_TABLE, [
            ['field' => 'id', 'operator' => '=', 'value' => $id],
        ]);
        if ($ws === null || ! empty($ws['deletedAt'])) {
            return null;
        }

        return self::normalizeWorkspace($ws);
    }

    /**
     * @param  array{name?:string,slug?:string}  $input
     * @return array<string,mixed>
     */
    public function updateWorkspace(string $id, array $input): array
    {
        $save = function () use ($id, $input): array {
            if (isset($input['slug'])) {
                $this->requireAvailableSlug($input['slug'], $id);
            }
            $result = $this->database->getStore()->updateById(self::WORKSPACES_TABLE, $id, $input);
            /** @var array<string,mixed> $ws */
            $ws = $result['data'];

            return self::normalizeWorkspace($ws);
        };

        return isset($input['slug']) ? $this->withWorkspaceSlug($save) : $save();
    }

    public function deleteWorkspace(string $id): void
    {
        $this->withWorkspaceWrite($id, function () use ($id): void {
            $store = $this->database->getStore();
            $store->updateById(self::WORKSPACES_TABLE, $id, ['deletedAt' => self::isoNow()]);
            $store->deleteMany(self::MEMBERS_TABLE, [['field' => 'workspaceId', 'operator' => '=', 'value' => $id]]);
            $store->deleteMany(self::INVITES_TABLE, [['field' => 'workspaceId', 'operator' => '=', 'value' => $id]]);
        });
    }

    /**
     * @param  array{limit?:int,offset?:int}  $options
     * @return array{data:list<array<string,mixed>>,total:int,limit:int,offset:int}
     */
    public function listWorkspacesForUser(string $userId, array $options = []): array
    {
        $limit = $options['limit'] ?? 20;
        $offset = $options['offset'] ?? 0;

        $store = $this->database->getStore();
        $memberships = $store->findMany(self::MEMBERS_TABLE, [
            'where' => [['field' => 'userId', 'operator' => '=', 'value' => $userId]],
            'select' => ['workspaceId'],
        ]);
        $ids = array_map(static fn (array $m): string => (string) $m['workspaceId'], $memberships);
        if ($ids === []) {
            return ['data' => [], 'total' => 0, 'limit' => $limit, 'offset' => $offset];
        }

        $where = [
            ['field' => 'id', 'operator' => 'in', 'value' => $ids],
            ['field' => 'deletedAt', 'operator' => 'is_null'],
        ];
        $rows = $store->findMany(self::WORKSPACES_TABLE, [
            'where' => $where,
            'orderBy' => [
                ['field' => 'createdAt', 'direction' => 'desc'],
                ['field' => 'id', 'direction' => 'asc'],
            ],
            'limit' => $limit,
            'offset' => $offset,
        ]);
        $total = $store->count(self::WORKSPACES_TABLE, $where);

        return [
            'data' => array_map(self::normalizeWorkspace(...), $rows),
            'total' => $total,
            'limit' => $limit,
            'offset' => $offset,
        ];
    }

    /** @return array<string,mixed>|null */
    public function getMembership(string $workspaceId, string $userId): ?array
    {
        $row = $this->database->getStore()->findOne(self::MEMBERS_TABLE, [
            ['field' => 'workspaceId', 'operator' => '=', 'value' => $workspaceId],
            ['field' => 'userId', 'operator' => '=', 'value' => $userId],
        ]);

        return $row !== null ? self::normalizeMember($row) : null;
    }

    /** @return list<array<string,mixed>> */
    public function listMembers(string $workspaceId): array
    {
        $rows = $this->database->getStore()->findMany(self::MEMBERS_TABLE, [
            'where' => [['field' => 'workspaceId', 'operator' => '=', 'value' => $workspaceId]],
            'orderBy' => [
                ['field' => 'joinedAt', 'direction' => 'asc'],
                ['field' => 'userId', 'direction' => 'asc'],
            ],
        ]);

        return array_map(self::normalizeMember(...), $rows);
    }

    /** @return array<string,mixed> */
    public function assertMember(string $workspaceId, string $userId, string $minRole = 'member'): array
    {
        $membership = $this->getMembership($workspaceId, $userId);
        if ($membership === null) {
            throw new WorkspaceError('workspace.error.notAMember');
        }
        if (! self::roleAtLeast((string) $membership['role'], $minRole)) {
            throw new WorkspaceError('workspace.error.insufficientRole');
        }

        return $membership;
    }

    /** @return array<string,mixed> */
    public function updateMemberRole(string $workspaceId, string $userId, string $role, string $callerRole): array
    {
        return $this->withWorkspaceWrite($workspaceId, function () use ($workspaceId, $userId, $role, $callerRole): array {
            self::assertCanGrantRole($callerRole, $role);

            $membership = $this->getMembership($workspaceId, $userId);
            if ($membership === null) {
                throw new WorkspaceError('workspace.error.notAMember');
            }
            self::assertCanGrantRole($callerRole, (string) $membership['role']);
            $this->retainWorkspaceOwner($workspaceId, (string) $membership['role'], $role);

            $this->database->getStore()->updateMany(
                self::MEMBERS_TABLE,
                [
                    ['field' => 'workspaceId', 'operator' => '=', 'value' => $workspaceId],
                    ['field' => 'userId', 'operator' => '=', 'value' => $userId],
                ],
                ['role' => $role],
            );

            return array_merge($membership, ['role' => $role]);
        });
    }

    public function removeMember(string $workspaceId, string $userId, ?string $callerRole = null): void
    {
        $this->withWorkspaceWrite($workspaceId, function () use ($workspaceId, $userId, $callerRole): void {
            $membership = $this->getMembership($workspaceId, $userId);
            if ($membership === null) {
                return;
            }
            if ($callerRole !== null) {
                self::assertCanGrantRole($callerRole, (string) $membership['role']);
            }
            $this->retainWorkspaceOwner($workspaceId, (string) $membership['role']);

            $this->database->getStore()->deleteMany(self::MEMBERS_TABLE, [
                ['field' => 'workspaceId', 'operator' => '=', 'value' => $workspaceId],
                ['field' => 'userId', 'operator' => '=', 'value' => $userId],
            ]);
        });
    }

    /** @return array<string,mixed> */
    public function inviteMember(
        string $workspaceId,
        string $email,
        string $callerRole,
        string $role = 'member',
        int $ttlMs = self::DEFAULT_INVITE_TTL_MS,
    ): array {
        return $this->withWorkspaceWrite($workspaceId, function () use ($workspaceId, $email, $callerRole, $role, $ttlMs): array {
            self::assertCanGrantRole($callerRole, $role);
            $nowMs = (int) floor(microtime(true) * 1000);
            $nowIso = self::formatMs($nowMs);

            if ($this->database->hasPool()) {
                $found = $this->database->query(
                    'SELECT * FROM "workspace_invites" WHERE "workspaceId" = ? AND LOWER("email") = ? AND "acceptedAt" IS NULL AND "expiresAt" > ? ORDER BY "createdAt" DESC, "id" LIMIT 1',
                    [$workspaceId, strtolower($email), $nowIso],
                );
                $existing = $found['rows'][0] ?? null;
            } else {
                $existing = $this->database->getStore()->findOne(self::INVITES_TABLE, [
                    ['field' => 'workspaceId', 'operator' => '=', 'value' => $workspaceId],
                    ['field' => 'email', 'operator' => '=', 'value' => $email],
                    ['field' => 'acceptedAt', 'operator' => 'is_null'],
                ]);
            }

            if (is_array($existing) && self::parseTimestampMs((string) $existing['expiresAt']) > $nowMs) {
                self::assertCanGrantRole($callerRole, (string) $existing['role']);

                return self::normalizeInvite($existing);
            }

            $safeTtl = $ttlMs > 0 ? min($ttlMs, self::MAX_INVITE_TTL_MS) : self::DEFAULT_INVITE_TTL_MS;
            $result = $this->database->getStore()->create(self::INVITES_TABLE, [
                'workspaceId' => $workspaceId,
                'email' => $email,
                'role' => $role,
                'token' => self::generateInviteToken(),
                'expiresAt' => self::formatMs($nowMs + $safeTtl),
                'acceptedAt' => null,
            ]);
            /** @var array<string,mixed> $row */
            $row = $result['data'];

            return self::normalizeInvite($row);
        });
    }

    /** @return array<string,mixed>|null */
    public function getPendingInvite(string $token): ?array
    {
        $invite = $this->database->getStore()->findOne(self::INVITES_TABLE, [
            ['field' => 'token', 'operator' => '=', 'value' => $token],
        ]);
        if ($invite === null || ! empty($invite['acceptedAt'])) {
            return null;
        }
        $nowMs = (int) floor(microtime(true) * 1000);
        if (self::parseTimestampMs((string) $invite['expiresAt']) <= $nowMs) {
            return null;
        }

        return self::normalizeInvite($invite);
    }

    /** @return array<string,mixed> */
    public function acceptInvite(string $token, string $userId): array
    {
        $work = function () use ($token, $userId): array {
            $invite = $this->getPendingInvite($token);
            if ($invite === null) {
                throw new WorkspaceError('workspace.error.invalidInvite');
            }

            $store = $this->database->getStore();
            $account = $store->findById('users', $userId);
            $accountEmail = is_string($account['email'] ?? null) ? strtolower(trim($account['email'])) : '';
            if ($accountEmail === '' || $accountEmail !== strtolower(trim((string) $invite['email']))) {
                throw new WorkspaceError('workspace.error.invalidInvite');
            }

            $now = self::isoNow();
            $active = $store->updateMany(
                self::WORKSPACES_TABLE,
                [
                    ['field' => 'id', 'operator' => '=', 'value' => $invite['workspaceId']],
                    ['field' => 'deletedAt', 'operator' => 'is_null'],
                ],
                ['updatedAt' => $now],
            );
            if ($active['affected'] !== 1) {
                throw new WorkspaceError('workspace.error.invalidInvite');
            }

            $claim = $store->updateMany(
                self::INVITES_TABLE,
                [
                    ['field' => 'id', 'operator' => '=', 'value' => $invite['id']],
                    ['field' => 'acceptedAt', 'operator' => 'is_null'],
                    ['field' => 'expiresAt', 'operator' => '>', 'value' => $now],
                ],
                ['acceptedAt' => $now],
            );
            if ($claim['affected'] !== 1) {
                throw new WorkspaceError('workspace.error.invalidInvite');
            }

            $existing = $this->getMembership((string) $invite['workspaceId'], $userId);
            if ($existing !== null) {
                return $existing;
            }

            $result = $store->create(self::MEMBERS_TABLE, [
                'workspaceId' => $invite['workspaceId'],
                'userId' => $userId,
                'role' => $invite['role'],
                'joinedAt' => $now,
            ]);
            if (! is_array($result['data'] ?? null)) {
                throw new RuntimeException('Failed to create workspace membership');
            }

            return self::normalizeMember($result['data']);
        };

        return $this->database->hasPool()
            ? $this->database->getPool()->transaction(static fn (): array => $work())
            : $work();
    }

    /** @return list<array<string,mixed>> */
    public function listPendingInvites(string $workspaceId): array
    {
        $invites = $this->database->getStore()->findMany(self::INVITES_TABLE, [
            'where' => [
                ['field' => 'workspaceId', 'operator' => '=', 'value' => $workspaceId],
                ['field' => 'acceptedAt', 'operator' => 'is_null'],
            ],
            'orderBy' => [
                ['field' => 'createdAt', 'direction' => 'desc'],
                ['field' => 'id', 'direction' => 'asc'],
            ],
        ]);
        $nowMs = (int) floor(microtime(true) * 1000);
        $out = [];
        foreach ($invites as $invite) {
            if (self::parseTimestampMs((string) $invite['expiresAt']) > $nowMs) {
                $out[] = self::normalizeInvite($invite);
            }
        }

        return $out;
    }

    public function revokeInvite(string $workspaceId, string $inviteId, ?string $callerRole = null): void
    {
        $this->withWorkspaceWrite($workspaceId, function () use ($workspaceId, $inviteId, $callerRole): void {
            $store = $this->database->getStore();
            $where = [
                ['field' => 'id', 'operator' => '=', 'value' => $inviteId],
                ['field' => 'workspaceId', 'operator' => '=', 'value' => $workspaceId],
            ];
            if ($callerRole !== null) {
                $invite = $store->findOne(self::INVITES_TABLE, $where);
                if ($invite === null) {
                    return;
                }
                self::assertCanGrantRole($callerRole, (string) $invite['role']);
            }
            $store->deleteMany(self::INVITES_TABLE, $where);
        });
    }

    /**
     * Dispatch an HTTP request against the workspace routes.
     *
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed,headers?:array<string,string>}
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

        if ($cleanPath === '/workspaces' && $upper === 'POST') {
            return $this->handleCreate($body, $session);
        }
        if ($cleanPath === '/workspaces' && $upper === 'GET') {
            return $this->handleList($query, $session);
        }
        if ($cleanPath === '/workspaces/invites/accept' && $upper === 'POST') {
            return $this->handleAcceptInvite($body, $session);
        }
        if (preg_match('#^/workspaces/([^/]+)/members/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'PATCH' => $this->handleUpdateMemberRole($m[1], $m[2], $body, $session),
                'DELETE' => $this->handleRemoveMember($m[1], $m[2], $session),
                default => $this->error(404, 'workspace.error.notFound', 'Workspace not found'),
            };
        }
        if (preg_match('#^/workspaces/([^/]+)/members$#', $cleanPath, $m) === 1 && $upper === 'GET') {
            return $this->handleListMembers($m[1], $session);
        }
        if (preg_match('#^/workspaces/([^/]+)/invites/([^/]+)$#', $cleanPath, $m) === 1 && $upper === 'DELETE') {
            return $this->handleRevokeInvite($m[1], $m[2], $session);
        }
        if (preg_match('#^/workspaces/([^/]+)/invites$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'POST' => $this->handleInvite($m[1], $body, $session),
                'GET' => $this->handleListInvites($m[1], $session),
                default => $this->error(404, 'workspace.error.notFound', 'Workspace not found'),
            };
        }
        if (preg_match('#^/workspaces/([^/]+)$#', $cleanPath, $m) === 1) {
            return match ($upper) {
                'GET' => $this->handleRead($m[1], $session),
                'PATCH' => $this->handleUpdate($m[1], $body, $session),
                'DELETE' => $this->handleDelete($m[1], $session),
                default => $this->error(404, 'workspace.error.notFound', 'Workspace not found'),
            };
        }

        return $this->error(404, 'workspace.error.notFound', 'Workspace not found');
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

        $name = $body['name'] ?? null;
        if (! is_string($name) || $name === '' || mb_strlen($name) > 255) {
            return ['status' => 400, 'body' => ['error' => 'name: Expected string (1..255)', 'errorKey' => 'workspace.error.validationFailed']];
        }
        $input = ['name' => $name];
        if (array_key_exists('slug', $body)) {
            if (! is_string($body['slug']) || $body['slug'] === '' || mb_strlen($body['slug']) > 255 || preg_match('/^[a-z0-9-]+$/', $body['slug']) !== 1) {
                return ['status' => 400, 'body' => ['error' => 'slug: Invalid slug', 'errorKey' => 'workspace.error.validationFailed']];
            }
            $input['slug'] = $body['slug'];
        }

        try {
            return ['status' => 201, 'body' => $this->createWorkspace($userId, $input)];
        } catch (WorkspaceError $error) {
            if ($error->errorCode === 'workspace.error.slugTaken') {
                return ['status' => 409, 'body' => ['error' => 'Workspace slug already in use', 'errorKey' => 'workspace.error.slugTaken']];
            }
            throw $error;
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to create workspace', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'workspace.error.createFailed', 'Failed to create workspace');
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

        $rawLimit = isset($query['limit']) && is_scalar($query['limit']) ? (int) $query['limit'] : 0;
        $limit = min(self::MAX_LIST_LIMIT, max(1, $rawLimit !== 0 ? $rawLimit : 20));
        $offset = isset($query['offset']) && is_scalar($query['offset']) ? max(0, (int) $query['offset']) : 0;

        try {
            return ['status' => 200, 'body' => $this->listWorkspacesForUser($userId, ['limit' => $limit, 'offset' => $offset])];
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list workspaces', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'workspace.error.listFailed', 'Failed to list workspaces');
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
            $this->assertMember($id, $userId);
            $workspace = $this->getWorkspace($id);
            if ($workspace === null) {
                return $this->error(404, 'workspace.error.notFound', 'Workspace not found');
            }

            return ['status' => 200, 'body' => $workspace];
        } catch (WorkspaceError $error) {
            if ($error->errorCode === 'workspace.error.notAMember') {
                return $this->error(403, $error->errorCode, 'Not a member of this workspace');
            }

            return $this->error(403, $error->errorCode, 'Insufficient role for this workspace');
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to read workspace', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'workspace.error.readFailed', 'Failed to read workspace');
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

        $patch = [];
        if (array_key_exists('name', $body)) {
            if (! is_string($body['name']) || $body['name'] === '' || mb_strlen($body['name']) > 255) {
                return ['status' => 400, 'body' => ['error' => 'name: Expected string (1..255)', 'errorKey' => 'workspace.error.validationFailed']];
            }
            $patch['name'] = $body['name'];
        }
        if (array_key_exists('slug', $body)) {
            if (! is_string($body['slug']) || $body['slug'] === '' || mb_strlen($body['slug']) > 255 || preg_match('/^[a-z0-9-]+$/', $body['slug']) !== 1) {
                return ['status' => 400, 'body' => ['error' => 'slug: Invalid slug', 'errorKey' => 'workspace.error.validationFailed']];
            }
            $patch['slug'] = $body['slug'];
        }

        try {
            $workspace = $this->withWorkspaceWrite($id, function () use ($id, $userId, $patch): array {
                $this->assertMember($id, $userId, 'admin');

                return $this->updateWorkspace($id, $patch);
            });

            return ['status' => 200, 'body' => $workspace];
        } catch (WorkspaceError $error) {
            if ($error->errorCode === 'workspace.error.slugTaken') {
                return ['status' => 409, 'body' => ['error' => 'Workspace slug already in use', 'errorKey' => $error->errorCode]];
            }

            return $this->error(403, $error->errorCode, 'Insufficient role for this workspace');
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update workspace', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'workspace.error.updateFailed', 'Failed to update workspace');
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
            $this->withWorkspaceWrite($id, function () use ($id, $userId): void {
                $this->assertMember($id, $userId, 'owner');
                $this->deleteWorkspace($id);
            });

            return ['status' => 204, 'body' => null];
        } catch (WorkspaceError $error) {
            return $this->error(403, $error->errorCode, 'Only the owner can delete the workspace');
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to delete workspace', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'workspace.error.deleteFailed', 'Failed to delete workspace');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleListMembers(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $this->assertMember($id, $userId);

            return ['status' => 200, 'body' => ['data' => $this->listMembers($id)]];
        } catch (WorkspaceError $error) {
            return $this->error(403, $error->errorCode, 'Not a member of this workspace');
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list members', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'workspace.error.listMembersFailed', 'Failed to list members');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>}
     */
    private function handleUpdateMemberRole(string $id, string $targetUserId, array $body, ?array $session): array
    {
        $callerId = self::sessionUserId($session);
        if ($callerId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $role = $body['role'] ?? null;
        if (! is_string($role) || ! in_array($role, self::ROLES, true)) {
            return ['status' => 400, 'body' => ['error' => 'role: Invalid role', 'errorKey' => 'workspace.error.validationFailed']];
        }

        try {
            $member = $this->withWorkspaceWrite($id, function () use ($id, $callerId, $targetUserId, $role): array {
                $caller = $this->assertMember($id, $callerId, 'admin');

                return $this->updateMemberRole($id, $targetUserId, $role, (string) $caller['role']);
            });

            return ['status' => 200, 'body' => $member];
        } catch (WorkspaceError $error) {
            return match ($error->errorCode) {
                'workspace.error.lastOwner' => $this->error(409, $error->errorCode, 'Cannot demote the last owner'),
                'workspace.error.cannotGrantHigherRole' => $this->error(403, $error->errorCode, 'Cannot assign a role higher than your own'),
                default => $this->error(403, $error->errorCode, 'Insufficient role for this workspace'),
            };
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to update member role', ['callerId' => $callerId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'workspace.error.updateRoleFailed', 'Failed to update member role');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleRemoveMember(string $id, string $targetUserId, ?array $session): array
    {
        $callerId = self::sessionUserId($session);
        if ($callerId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $this->withWorkspaceWrite($id, function () use ($id, $callerId, $targetUserId): void {
                $caller = $this->assertMember($id, $callerId, $callerId === $targetUserId ? 'member' : 'admin');
                $this->removeMember($id, $targetUserId, (string) $caller['role']);
            });

            return ['status' => 204, 'body' => null];
        } catch (WorkspaceError $error) {
            return match ($error->errorCode) {
                'workspace.error.lastOwner' => $this->error(409, $error->errorCode, 'Cannot remove the last owner'),
                'workspace.error.cannotGrantHigherRole' => $this->error(403, $error->errorCode, 'Cannot assign a role higher than your own'),
                default => $this->error(403, $error->errorCode, 'Insufficient role for this workspace'),
            };
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to remove member', ['callerId' => $callerId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'workspace.error.removeMemberFailed', 'Failed to remove member');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    private function handleInvite(string $id, array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $email = $body['email'] ?? null;
        if (! is_string($email) || mb_strlen($email) > 255 || filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
            return ['status' => 400, 'body' => ['error' => 'email: Invalid email', 'errorKey' => 'workspace.error.validationFailed']];
        }
        $role = $body['role'] ?? 'member';
        if (! is_string($role) || ! in_array($role, self::ROLES, true)) {
            return ['status' => 400, 'body' => ['error' => 'role: Invalid role', 'errorKey' => 'workspace.error.validationFailed']];
        }

        try {
            $invite = $this->withWorkspaceWrite($id, function () use ($id, $userId, $email, $role): array {
                $caller = $this->assertMember($id, $userId, 'admin');

                return $this->inviteMember($id, $email, (string) $caller['role'], $role);
            });

            return ['status' => 201, 'headers' => ['Cache-Control' => 'no-store'], 'body' => $invite];
        } catch (WorkspaceError $error) {
            if ($error->errorCode === 'workspace.error.cannotGrantHigherRole') {
                return $this->error(403, $error->errorCode, 'Cannot invite with a role higher than your own');
            }

            return $this->error(403, $error->errorCode, 'Insufficient role to invite members');
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to invite member', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'workspace.error.inviteFailed', 'Failed to invite member');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    private function handleListInvites(string $id, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $caller = $this->assertMember($id, $userId, 'admin');
            $invites = $this->listPendingInvites($id);
            $visible = array_values(array_filter(
                $invites,
                static fn (array $inv): bool => self::roleAtLeast((string) $caller['role'], (string) $inv['role']),
            ));

            return ['status' => 200, 'headers' => ['Cache-Control' => 'no-store'], 'body' => ['data' => $visible]];
        } catch (WorkspaceError $error) {
            return $this->error(403, $error->errorCode, 'Insufficient role for this workspace');
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to list invites', ['userId' => $userId, 'id' => $id, 'error' => $error]);

            return $this->error(500, 'workspace.error.listInvitesFailed', 'Failed to list invites');
        }
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:array<string,mixed>,headers?:array<string,string>}
     */
    private function handleAcceptInvite(array $body, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        $token = $body['token'] ?? null;
        if (! is_string($token) || $token === '' || mb_strlen($token) > 128) {
            return $this->error(400, 'workspace.error.invalidInvite', 'Invalid invite');
        }

        try {
            $membership = $this->acceptInvite($token, $userId);

            return ['status' => 200, 'headers' => ['Cache-Control' => 'no-store'], 'body' => $membership];
        } catch (WorkspaceError $error) {
            if ($error->errorCode === 'workspace.error.invalidInvite') {
                return $this->error(400, $error->errorCode, 'Invalid or expired invite');
            }
            throw $error;
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to accept invite', ['userId' => $userId, 'error' => $error]);

            return $this->error(500, 'workspace.error.acceptFailed', 'Failed to accept invite');
        }
    }

    /**
     * @param  array<string,mixed>|null  $session
     * @return array{status:int,body:mixed}
     */
    private function handleRevokeInvite(string $id, string $inviteId, ?array $session): array
    {
        $userId = self::sessionUserId($session);
        if ($userId === null) {
            return $this->error(401, 'resource.error.unauthorized', 'Unauthorized.');
        }

        try {
            $this->withWorkspaceWrite($id, function () use ($id, $inviteId, $userId): void {
                $caller = $this->assertMember($id, $userId, 'admin');
                $this->revokeInvite($id, $inviteId, (string) $caller['role']);
            });

            return ['status' => 204, 'body' => null];
        } catch (WorkspaceError $error) {
            if ($error->errorCode === 'workspace.error.cannotGrantHigherRole') {
                return $this->error(403, $error->errorCode, 'Cannot assign a role higher than your own');
            }

            return $this->error(403, $error->errorCode, 'Insufficient role for this workspace');
        } catch (Throwable $error) {
            $this->bonds->getLogger()->error('Failed to revoke invite', ['userId' => $userId, 'id' => $id, 'inviteId' => $inviteId, 'error' => $error]);

            return $this->error(500, 'workspace.error.revokeFailed', 'Failed to revoke invite');
        }
    }

    private function requireAvailableSlug(string $slug, ?string $exceptId = null): void
    {
        $existing = $this->database->getStore()->findOne(self::WORKSPACES_TABLE, [
            ['field' => 'slug', 'operator' => '=', 'value' => $slug],
        ]);
        if ($existing !== null && $existing['id'] !== $exceptId) {
            throw new WorkspaceError('workspace.error.slugTaken');
        }
    }

    private function retainWorkspaceOwner(string $workspaceId, string $existingRole, ?string $nextRole = null): void
    {
        if ($existingRole !== 'owner' || $nextRole === 'owner') {
            return;
        }
        $owners = $this->database->getStore()->findMany(self::MEMBERS_TABLE, [
            'where' => [
                ['field' => 'workspaceId', 'operator' => '=', 'value' => $workspaceId],
                ['field' => 'role', 'operator' => '=', 'value' => 'owner'],
            ],
            'limit' => 2,
        ]);
        if (count($owners) <= 1) {
            throw new WorkspaceError('workspace.error.lastOwner');
        }
    }

    /**
     * @template T
     *
     * @param  Closure():T  $work
     * @return T
     */
    private function withWorkspaceWrite(string $id, Closure $work): mixed
    {
        if (! $this->database->hasPool()) {
            return $work();
        }

        return $this->database->getPool()->transaction(function () use ($id, $work): mixed {
            $this->database->query('UPDATE "workspaces" SET "updatedAt" = "updatedAt" WHERE "id" = ?', [$id]);

            return $work();
        });
    }

    /**
     * @template T
     *
     * @param  Closure():T  $work
     * @return T
     */
    private function withWorkspaceSlug(Closure $work): mixed
    {
        if (! $this->database->hasPool()) {
            return $work();
        }
        $pool = $this->database->getPool();

        return $pool->transaction(function () use ($pool, $work): mixed {
            if ($pool->getDriverName() === 'pgsql') {
                $this->database->query('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', ['molecule-workspaces:slug']);
            } else {
                $this->database->query('UPDATE "workspaces" SET "slug" = "slug" WHERE 1 = 0');
            }

            return $work();
        });
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeWorkspace(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'ownerId' => (string) $row['ownerId'],
            'name' => (string) $row['name'],
            'slug' => (string) $row['slug'],
            'createdAt' => (string) $row['createdAt'],
            'updatedAt' => (string) $row['updatedAt'],
            'deletedAt' => isset($row['deletedAt']) ? (string) $row['deletedAt'] : null,
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeMember(array $row): array
    {
        return [
            'workspaceId' => (string) $row['workspaceId'],
            'userId' => (string) $row['userId'],
            'role' => (string) $row['role'],
            'joinedAt' => (string) $row['joinedAt'],
        ];
    }

    /**
     * @param  array<string,mixed>  $row
     * @return array<string,mixed>
     */
    private static function normalizeInvite(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'workspaceId' => (string) $row['workspaceId'],
            'email' => (string) $row['email'],
            'role' => (string) $row['role'],
            'token' => (string) $row['token'],
            'expiresAt' => (string) $row['expiresAt'],
            'createdAt' => (string) $row['createdAt'],
            'acceptedAt' => isset($row['acceptedAt']) ? (string) $row['acceptedAt'] : null,
        ];
    }

    private static function parseTimestampMs(string $ts): int
    {
        try {
            $dt = new DateTimeImmutable($ts);

            return ((int) $dt->format('U')) * 1000 + (int) $dt->format('v');
        } catch (Throwable) {
            return 0;
        }
    }

    private static function formatMs(int $ms): string
    {
        $sec = intdiv($ms, 1000);
        $rem = $ms % 1000;
        if ($rem < 0) {
            $rem += 1000;
            $sec -= 1;
        }
        $dt = (new DateTimeImmutable('@'.$sec))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').sprintf('.%03dZ', $rem);
    }

    private static function isoNow(): string
    {
        return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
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
