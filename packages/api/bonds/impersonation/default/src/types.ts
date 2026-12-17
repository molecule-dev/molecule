/**
 * Types for the default impersonation provider: its options, the session
 * store it persists to, and the audit entries it records.
 *
 * @module
 */

import type { ImpersonationAuditAction, ImpersonationErrorCode } from '@molecule/api-impersonation'

/**
 * A stored impersonation session. Holds only the SHA-256 hash of the session
 * token, never the token itself.
 */
export interface ImpersonationSessionRecord {
  /** Session id (a random UUID); also the first part of the token. */
  id: string

  /** Id of the user who is impersonating. */
  actorId: string

  /** Id of the user being impersonated. */
  targetUserId: string

  /** The trimmed justification for the session. */
  reason: string

  /** When the session started (ISO 8601). */
  startedAt: string

  /** When the session stops being valid (ISO 8601). */
  expiresAt: string

  /** When the session ended or expired (ISO 8601); `null` while it is open. */
  endedAt: string | null

  /** Who ended the session explicitly; `null` while open, on expiry, or on rollback. */
  endedBy: string | null

  /** Lowercase hex SHA-256 of the session token (64 characters). */
  tokenHash: string

  /** IP address of the request that started the session, if known. */
  ipAddress: string | null

  /** User agent of the request that started the session, if known. */
  userAgent: string | null
}

/**
 * Filter for {@link ImpersonationSessionStore.listOpen}. All given fields must match.
 */
export interface ImpersonationSessionFilter {
  /** Only sessions started by this actor. */
  actorId?: string

  /** Only sessions impersonating this user. */
  targetUserId?: string
}

/**
 * Persistence for impersonation sessions. The default is an in-memory store
 * ({@link createMemorySessionStore}); implement this interface over your
 * database to share sessions between API instances and keep them across
 * restarts.
 */
export interface ImpersonationSessionStore {
  /**
   * Saves a new open session.
   *
   * @param record - The session to save.
   */
  insert(record: ImpersonationSessionRecord): Promise<void>

  /**
   * Looks up a session by id.
   *
   * @param id - The session id.
   * @returns The session, or `null` when unknown. May return ended sessions.
   */
  findById(id: string): Promise<ImpersonationSessionRecord | null>

  /**
   * Ends a session if, and only if, it is still open. Must be atomic (e.g.
   * `UPDATE … SET ended_at = $2, ended_by = $3 WHERE id = $1 AND ended_at IS NULL
   * RETURNING *`) so two concurrent calls end it once.
   *
   * @param id - The session id.
   * @param endedAt - When it ended (ISO 8601).
   * @param endedBy - Who ended it, or `null`.
   * @returns The ended session, or `null` when it was unknown or already ended.
   */
  markEnded(
    id: string,
    endedAt: string,
    endedBy: string | null,
  ): Promise<ImpersonationSessionRecord | null>

  /**
   * Lists sessions that have not been ended (expired ones included; the
   * provider closes those itself).
   *
   * @param filter - Optional actor / target filter.
   * @returns The open sessions.
   */
  listOpen(filter?: ImpersonationSessionFilter): Promise<ImpersonationSessionRecord[]>
}

/**
 * The `details` of an impersonation audit entry. Never contains the token or
 * its hash.
 */
export type ImpersonationAuditDetails = {
  /** The session id (absent for denied attempts). */
  sessionId?: string

  /** Id of the user who is (or tried to be) impersonating. */
  actorId: string

  /** Id of the user who is (or would have been) impersonated. */
  targetUserId: string

  /** The justification the actor gave, when there was one. */
  reason?: string

  /** When the session started (ISO 8601). */
  startedAt?: string

  /** When the session expires or expired (ISO 8601). */
  expiresAt?: string

  /** When the session ended (ISO 8601). */
  endedAt?: string

  /** Who ended the session explicitly. */
  endedBy?: string | null

  /** Why a start attempt was refused (denied attempts only). */
  code?: ImpersonationErrorCode
}

/**
 * An impersonation audit entry. Its shape is an `@molecule/api-audit`
 * `AuditEntry`, so a bonded audit provider stores it unchanged.
 */
export interface ImpersonationAuditEntry {
  /** Who performed the action: the actor, or whoever ended the session. */
  actor: string

  /** The impersonation event. */
  action: ImpersonationAuditAction

  /** Always `user`: the resource is the impersonated account. */
  resource: 'user'

  /** Id of the impersonated (target) user. */
  resourceId: string

  /** Session metadata. */
  details: ImpersonationAuditDetails

  /** IP address of the request that started the session or attempt, if known. */
  ip?: string

  /** User agent of the request that started the session or attempt, if known. */
  userAgent?: string
}

/**
 * Receives impersonation audit entries. A rejection (or throw) on a start
 * entry refuses the session; on any other entry it is logged.
 */
export type ImpersonationAuditSink = (entry: ImpersonationAuditEntry) => Promise<void> | void

/**
 * Options for {@link createProvider}.
 */
export interface DefaultImpersonationOptions {
  /**
   * Target roles that can never be impersonated (case-insensitive). Defaults
   * to `['admin', 'superadmin', 'owner']`. An empty list turns the check off.
   */
  protectedRoles?: readonly string[]

  /**
   * Actor roles allowed to impersonate (case-insensitive); the actor needs at
   * least one. Defaults to `['admin', 'superadmin', 'owner', 'support']`. An
   * empty list turns the check off: only do that when the route authorizes
   * the actor itself.
   */
  allowedActorRoles?: readonly string[]

  /** Session length when `ttlSeconds` is omitted. Defaults to 1800 (30 minutes). */
  defaultTtlSeconds?: number

  /** Longest session allowed. Defaults to, and can never exceed, 7200 (2 hours). */
  maxTtlSeconds?: number

  /** Where sessions are kept. Defaults to a new in-memory store. */
  store?: ImpersonationSessionStore

  /**
   * Where audit entries go. Defaults to the bonded `@molecule/api-audit`
   * provider, looked up on each call (no entries when none is bonded). Pass a
   * function to send them elsewhere, or `false` to record none.
   */
  audit?: ImpersonationAuditSink | false

  /**
   * Refuse to start sessions when there is nowhere to record them (no `audit`
   * function and no bonded audit provider). Defaults to `false`.
   */
  requireAudit?: boolean

  /** Clock, for tests. Defaults to `() => new Date()`. */
  now?: () => Date
}
