/**
 * Workspace business logic service.
 *
 * DataStore-backed workspace operations. Handlers and consumer code call
 * these helpers; the underlying database is whatever provider is bonded
 * to `@molecule/api-database`.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'

import {
  count,
  create as dbCreate,
  deleteMany,
  findById,
  findMany,
  findOne,
  getActiveTransaction,
  getPool,
  hasPool,
  query,
  updateById,
  updateMany,
  withTransaction,
} from '@molecule/api-database'
import { slugify as slugifyText, uniqueSlug } from '@molecule/api-slug'

import { withWorkspaceSlug, withWorkspaceWrite } from './storage.js'
import type {
  CreateWorkspaceInput,
  PaginatedResult,
  UpdateWorkspaceInput,
  Workspace,
  WorkspaceInvite,
  WorkspaceMember,
  WorkspaceQuery,
  WorkspaceRole,
} from './types.js'
import { WORKSPACE_ROLES } from './types.js'

const WORKSPACES = 'workspaces'
const MEMBERS = 'workspace_members'
const INVITES = 'workspace_invites'

const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Slugify a free-form workspace name into URL-safe `[a-z0-9-]+`.
 *
 * @param input - Source string to slugify.
 * @returns Lowercased, hyphen-separated slug.
 */
export function slugify(input: string): string {
  return slugifyText(input, { maxLength: 255 })
}

/**
 * Compares two roles using the canonical strength ordering
 * (`member` < `admin` < `owner`).
 *
 * @param actual - The role the member actually has.
 * @param required - The minimum role required.
 * @returns `true` when `actual` is at least as strong as `required`.
 */
export function roleAtLeast(actual: WorkspaceRole, required: WorkspaceRole): boolean {
  return WORKSPACE_ROLES.indexOf(actual) >= WORKSPACE_ROLES.indexOf(required)
}

/**
 * Creates a workspace and the owner's membership row.
 *
 * @param ownerId - The user creating (and owning) the workspace.
 * @param input - The new workspace's name and optional slug.
 * @returns The created workspace.
 */
export async function createWorkspace(
  ownerId: string,
  input: CreateWorkspaceInput,
): Promise<Workspace> {
  return withWorkspaceSlug(async () => {
    const slug =
      input.slug ??
      (await uniqueSlug(
        input.name,
        async (candidate) =>
          Boolean(await findOne(WORKSPACES, [{ field: 'slug', operator: '=', value: candidate }])),
        { maxLength: 255 },
      ))
    if (input.slug) await requireAvailableSlug(slug)
    const result = await dbCreate<Workspace>(WORKSPACES, {
      ownerId,
      name: input.name,
      slug,
      deletedAt: null,
    })
    const workspace = result.data!

    await dbCreate<WorkspaceMember>(MEMBERS, {
      workspaceId: workspace.id,
      userId: ownerId,
      role: 'owner',
    })
    return workspace
  })
}

/** Check explicit slugs against the same unique index used for generated slugs. */
async function requireAvailableSlug(slug: string, exceptId?: string): Promise<void> {
  const existing = await findOne<Workspace>(WORKSPACES, [
    { field: 'slug', operator: '=', value: slug },
  ])
  if (existing && existing.id !== exceptId) {
    const code = 'workspace.error.slugTaken'
    throw Object.assign(new Error(code), { code })
  }
}

/**
 * Reads a single workspace by id (active rows only).
 *
 * @param id - Workspace id.
 * @returns The workspace, or `null` when missing or soft-deleted.
 */
export async function getWorkspace(id: string): Promise<Workspace | null> {
  const ws = await findOne<Workspace>(WORKSPACES, [{ field: 'id', operator: '=', value: id }])
  if (!ws || ws.deletedAt) return null
  return ws
}

/**
 * Updates a workspace's mutable fields.
 *
 * @param id - Workspace id.
 * @param input - Patch of name/slug.
 * @returns The updated workspace.
 */
export async function updateWorkspace(id: string, input: UpdateWorkspaceInput): Promise<Workspace> {
  const save = async (): Promise<Workspace> => {
    if (input.slug) await requireAvailableSlug(input.slug, id)
    const result = await updateById<Workspace>(WORKSPACES, id, input as Record<string, unknown>)
    return result.data!
  }
  return input.slug ? withWorkspaceSlug(save) : save()
}

/**
 * Soft-deletes a workspace and removes all member rows.
 *
 * @param id - Workspace id.
 */
export async function deleteWorkspace(id: string): Promise<void> {
  await withWorkspaceWrite(id, async () => {
    await updateById(WORKSPACES, id, { deletedAt: new Date().toISOString() })
    await deleteMany(MEMBERS, [{ field: 'workspaceId', operator: '=', value: id }])
    await deleteMany(INVITES, [{ field: 'workspaceId', operator: '=', value: id }])
  })
}

/**
 * Lists workspaces the user is a member of, paginated.
 *
 * @param userId - The user whose workspaces to list.
 * @param options - Pagination options.
 * @returns A paginated set of workspaces.
 */
export async function listWorkspacesForUser(
  userId: string,
  options: WorkspaceQuery = {},
): Promise<PaginatedResult<Workspace>> {
  const limit = options.limit ?? 20
  const offset = options.offset ?? 0

  const memberships = await findMany<WorkspaceMember>(MEMBERS, {
    where: [{ field: 'userId', operator: '=', value: userId }],
    select: ['workspaceId'],
  })

  const ids = memberships.map((m) => m.workspaceId)
  if (ids.length === 0) {
    return { data: [], total: 0, limit, offset }
  }

  const where = [
    { field: 'id', operator: 'in' as const, value: ids },
    { field: 'deletedAt', operator: 'is_null' as const },
  ]

  const [data, total] = await Promise.all([
    findMany<Workspace>(WORKSPACES, {
      where,
      orderBy: [
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'asc' },
      ],
      limit,
      offset,
    }),
    count(WORKSPACES, where),
  ])

  return { data, total, limit, offset }
}

/**
 * Looks up a single membership row.
 *
 * @param workspaceId - The workspace.
 * @param userId - The user.
 * @returns The membership, or `null` when the user is not a member.
 */
export async function getMembership(
  workspaceId: string,
  userId: string,
): Promise<WorkspaceMember | null> {
  return findOne<WorkspaceMember>(MEMBERS, [
    { field: 'workspaceId', operator: '=', value: workspaceId },
    { field: 'userId', operator: '=', value: userId },
  ])
}

/**
 * Lists all members of a workspace.
 *
 * @param workspaceId - The workspace.
 * @returns Array of memberships.
 */
export async function listMembers(workspaceId: string): Promise<WorkspaceMember[]> {
  return findMany<WorkspaceMember>(MEMBERS, {
    where: [{ field: 'workspaceId', operator: '=', value: workspaceId }],
    orderBy: [
      { field: 'joinedAt', direction: 'asc' },
      { field: 'userId', direction: 'asc' },
    ],
  })
}

/**
 * Asserts that `userId` is a member of `workspaceId` with at least `minRole`.
 * Throws when the user is not a member or has insufficient role. Returns the
 * caller's membership row so callers can authorize against the caller's own
 * role (e.g. to block granting a role higher than their own).
 *
 * @param workspaceId - Workspace to check membership in.
 * @param userId - User whose membership to check.
 * @param minRole - Minimum role required (defaults to `member`).
 * @returns The caller's membership row.
 */
export async function assertMember(
  workspaceId: string,
  userId: string,
  minRole: WorkspaceRole = 'member',
): Promise<WorkspaceMember> {
  const membership = await getMembership(workspaceId, userId)
  if (!membership) {
    const err = new Error('workspace.error.notAMember')
    ;(err as Error & { code?: string }).code = 'workspace.error.notAMember'
    throw err
  }
  if (!roleAtLeast(membership.role, minRole)) {
    const err = new Error('workspace.error.insufficientRole')
    ;(err as Error & { code?: string }).code = 'workspace.error.insufficientRole'
    throw err
  }
  return membership
}

/**
 * Asserts the caller may grant `targetRole`. A member may never grant a role
 * strictly higher than their own — an admin may grant up to `admin`, and only
 * an owner may grant `owner`. Throws `workspace.error.cannotGrantHigherRole`
 * otherwise. Fails closed: the caller's authority is derived from `callerRole`,
 * never from the requested role.
 *
 * @param callerRole - The granting caller's own role.
 * @param targetRole - The role the caller is attempting to assign.
 */
export function assertCanGrantRole(callerRole: WorkspaceRole, targetRole: WorkspaceRole): void {
  if (!roleAtLeast(callerRole, targetRole)) {
    const err = new Error('workspace.error.cannotGrantHigherRole')
    ;(err as Error & { code?: string }).code = 'workspace.error.cannotGrantHigherRole'
    throw err
  }
}

/**
 * Updates a member's role. The sole `owner` cannot be demoted. The caller may
 * not assign a role strictly higher than their own `callerRole` — an admin can
 * grant up to `admin`; only an owner can grant `owner`.
 *
 * @param workspaceId - Workspace.
 * @param userId - Member to update.
 * @param role - New role.
 * @param callerRole - The acting caller's own role (for escalation guard).
 * @returns The updated membership.
 */
export async function updateMemberRole(
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
  callerRole: WorkspaceRole,
): Promise<WorkspaceMember> {
  return withWorkspaceWrite(workspaceId, async () => {
    assertCanGrantRole(callerRole, role)

    const membership = await getMembership(workspaceId, userId)
    if (!membership) {
      const err = new Error('workspace.error.notAMember')
      ;(err as Error & { code?: string }).code = 'workspace.error.notAMember'
      throw err
    }
    assertCanGrantRole(callerRole, membership.role)
    await retainWorkspaceOwner(workspaceId, membership.role, role)

    await updateMany(
      MEMBERS,
      [
        { field: 'workspaceId', operator: '=', value: workspaceId },
        { field: 'userId', operator: '=', value: userId },
      ],
      { role },
    )
    return { ...membership, role }
  })
}

/** Enforce the last-owner invariant while the workspace write lock is held. */
async function retainWorkspaceOwner(
  workspaceId: string,
  existing: WorkspaceRole,
  role?: WorkspaceRole,
): Promise<void> {
  if (existing !== 'owner' || role === 'owner') return
  const owners = await findMany<WorkspaceMember>(MEMBERS, {
    where: [
      { field: 'workspaceId', operator: '=', value: workspaceId },
      { field: 'role', operator: '=', value: 'owner' },
    ],
    limit: 2,
  })
  if (owners.length <= 1) {
    const code = 'workspace.error.lastOwner'
    throw Object.assign(new Error(code), { code })
  }
}

/**
 * Removes a member from a workspace. Refuses to remove the last owner.
 *
 * @param workspaceId - Workspace.
 * @param userId - Member to remove.
 * @param callerRole - The acting caller's role when invoked by a route.
 */
export async function removeMember(
  workspaceId: string,
  userId: string,
  callerRole?: WorkspaceRole,
): Promise<void> {
  await withWorkspaceWrite(workspaceId, async () => {
    const membership = await getMembership(workspaceId, userId)
    if (!membership) return
    if (callerRole) assertCanGrantRole(callerRole, membership.role)
    await retainWorkspaceOwner(workspaceId, membership.role)
    await deleteMany(MEMBERS, [
      { field: 'workspaceId', operator: '=', value: workspaceId },
      { field: 'userId', operator: '=', value: userId },
    ])
  })
}

/**
 * Generates an opaque single-use invite token.
 *
 * @returns A hex-encoded random token.
 */
export function generateInviteToken(): string {
  return randomBytes(32).toString('hex')
}

/**
 * Creates an invite record for an email. Idempotent on (workspace, email)
 * pending invites — returns the existing pending invite if one exists.
 *
 * @param workspaceId - The workspace to invite into.
 * @param email - The invitee's email.
 * @param callerRole - The inviting caller's own role (for escalation guard).
 * @param role - The role to grant on accept (defaults to `member`).
 * @param ttlMs - Override the default 7-day expiry (in milliseconds).
 * @returns The pending invite record.
 */
export async function inviteMember(
  workspaceId: string,
  email: string,
  callerRole: WorkspaceRole,
  role: WorkspaceRole = 'member',
  ttlMs: number = DEFAULT_INVITE_TTL_MS,
): Promise<WorkspaceInvite> {
  return withWorkspaceWrite(workspaceId, async () => {
    assertCanGrantRole(callerRole, role)
    const now = Date.now()
    const existing = hasPool()
      ? (
          await query<WorkspaceInvite>(
            'SELECT * FROM "workspace_invites" WHERE "workspaceId" = $1 AND LOWER("email") = $2 AND "acceptedAt" IS NULL AND "expiresAt" > $3 ORDER BY "createdAt" DESC, "id" LIMIT 1',
            [workspaceId, email.toLowerCase(), new Date(now).toISOString()],
          )
        ).rows[0]
      : await findOne<WorkspaceInvite>(INVITES, [
          { field: 'workspaceId', operator: '=', value: workspaceId },
          { field: 'email', operator: '=', value: email },
          { field: 'acceptedAt', operator: 'is_null' },
        ])
    if (existing && new Date(existing.expiresAt).getTime() > now) {
      assertCanGrantRole(callerRole, existing.role)
      return existing
    }

    const MAX_INVITE_TTL_MS = 3_153_600_000_000
    const safeTtlMs =
      typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0
        ? Math.min(ttlMs, MAX_INVITE_TTL_MS)
        : DEFAULT_INVITE_TTL_MS
    const result = await dbCreate<WorkspaceInvite>(INVITES, {
      workspaceId,
      email,
      role,
      token: generateInviteToken(),
      expiresAt: new Date(now + safeTtlMs).toISOString(),
      acceptedAt: null,
    })
    return result.data!
  })
}

/**
 * Looks up an invite by token (pending invites only).
 *
 * @param token - The opaque token issued at invite time.
 * @returns The pending invite, or `null` when missing/expired/accepted.
 */
export async function getPendingInvite(token: string): Promise<WorkspaceInvite | null> {
  const invite = await findOne<WorkspaceInvite>(INVITES, [
    { field: 'token', operator: '=', value: token },
  ])
  if (!invite) return null
  if (invite.acceptedAt) return null
  if (!(new Date(invite.expiresAt).getTime() > Date.now())) return null
  return invite
}

/**
 * Accepts an invite and creates the membership row. Idempotent — if the
 * user is already a member, returns the existing membership without
 * downgrading the role.
 *
 * @param token - Single-use invite token.
 * @param userId - The accepting user's id.
 * @returns The new (or existing) membership row.
 */
export async function acceptInvite(token: string, userId: string): Promise<WorkspaceMember> {
  const transactional =
    !!getActiveTransaction() || (hasPool() && typeof getPool().transaction === 'function')

  const accept = async (): Promise<WorkspaceMember> => {
    const invite = await getPendingInvite(token)
    if (!invite) throw invalidInvite()

    // The emailed token proves receipt; the account address binds the token
    // to the intended account even if the link was copied to another user.
    const account = await findById<{ email: string | null }>('users', userId)
    if (
      !account?.email ||
      account.email.trim().toLowerCase() !== invite.email.trim().toLowerCase()
    ) {
      throw invalidInvite()
    }

    const now = new Date().toISOString()
    // Lock the active workspace before claiming the invite so a concurrent
    // soft delete cannot remove the members and then let us add one back.
    if (transactional) {
      const active = await updateMany(
        WORKSPACES,
        [
          { field: 'id', operator: '=', value: invite.workspaceId },
          { field: 'deletedAt', operator: 'is_null' },
        ],
        { updatedAt: now },
      )
      if (active.affected !== 1) throw invalidInvite()
    } else if (!(await getWorkspace(invite.workspaceId))) {
      throw invalidInvite()
    }

    const claim = await updateMany(
      INVITES,
      [
        { field: 'id', operator: '=', value: invite.id },
        { field: 'acceptedAt', operator: 'is_null' },
        { field: 'expiresAt', operator: '>', value: now },
      ],
      { acceptedAt: now },
    )
    if (claim.affected !== 1) throw invalidInvite()

    let membership: WorkspaceMember
    try {
      const existing = await getMembership(invite.workspaceId, userId)
      if (existing) return existing

      const result = await dbCreate<WorkspaceMember>(MEMBERS, {
        workspaceId: invite.workspaceId,
        userId,
        role: invite.role,
      })
      if (!result.data) throw new Error('Failed to create workspace membership')
      membership = result.data
    } catch (error) {
      if (!transactional) {
        try {
          await updateMany(
            INVITES,
            [
              { field: 'id', operator: '=', value: invite.id },
              { field: 'acceptedAt', operator: '=', value: now },
            ],
            { acceptedAt: null },
          )
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            'Could not accept the invite or release its claim',
            { cause: cleanupError },
          )
        }
      }
      throw error
    }

    if (!transactional && !(await getWorkspace(invite.workspaceId))) {
      // The soft delete won the race and may already have removed the
      // preceding membership rows before this insert took place.
      await deleteMany(MEMBERS, [
        { field: 'workspaceId', operator: '=', value: invite.workspaceId },
        { field: 'userId', operator: '=', value: userId },
      ])
      throw invalidInvite()
    }
    return membership
  }

  return transactional ? withTransaction(accept) : accept()
}

/** Returns the same error for an unusable token and an unauthorized account. */
function invalidInvite(): Error {
  const code = 'workspace.error.invalidInvite'
  return Object.assign(new Error(code), { code })
}

/**
 * Lists pending invites for a workspace.
 *
 * @param workspaceId - The workspace.
 * @returns Array of pending (unaccepted, unexpired) invites.
 */
export async function listPendingInvites(workspaceId: string): Promise<WorkspaceInvite[]> {
  const invites = await findMany<WorkspaceInvite>(INVITES, {
    where: [
      { field: 'workspaceId', operator: '=', value: workspaceId },
      { field: 'acceptedAt', operator: 'is_null' },
    ],
    orderBy: [
      { field: 'createdAt', direction: 'desc' },
      { field: 'id', direction: 'asc' },
    ],
  })
  const now = Date.now()
  return invites.filter((i) => new Date(i.expiresAt).getTime() > now)
}

/**
 * Revokes (deletes) a pending invite.
 *
 * @param workspaceId - The workspace.
 * @param inviteId - The invite to revoke.
 * @param callerRole - The acting caller's role when invoked by a route.
 */
export async function revokeInvite(
  workspaceId: string,
  inviteId: string,
  callerRole?: WorkspaceRole,
): Promise<void> {
  await withWorkspaceWrite(workspaceId, async () => {
    const where = [
      { field: 'id', operator: '=' as const, value: inviteId },
      { field: 'workspaceId', operator: '=' as const, value: workspaceId },
    ]
    if (callerRole) {
      const invite = await findOne<WorkspaceInvite>(INVITES, where)
      if (!invite) return
      assertCanGrantRole(callerRole, invite.role)
    }
    await deleteMany(INVITES, where)
  })
}
