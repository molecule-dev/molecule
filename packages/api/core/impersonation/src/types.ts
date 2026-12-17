/**
 * Type definitions for the impersonation core interface.
 *
 * Impersonation ("log in as user") lets a support agent or administrator act
 * as another user for a short, audited, revocable session. Bond packages
 * implement {@link ImpersonationProvider} to issue, verify and end those
 * sessions.
 *
 * @module
 */

/**
 * Parameters for starting an impersonation session. Every value must come
 * from the server: the actor from the authenticated session, the roles from
 * your user store, the reason from the actor's form input.
 */
export interface StartImpersonationParams {
  /** Id of the authenticated user who wants to impersonate (the real, signed-in user). */
  actorId: string

  /**
   * The actor's roles, read from your user store on the server. Providers use
   * them to check the actor may impersonate at all. Never take them from the
   * request body.
   */
  actorRoles?: readonly string[]

  /** Id of the user to impersonate. */
  targetUserId: string

  /**
   * The target's roles, read from your user store on the server. Providers use
   * them to refuse impersonating privileged accounts (admins, owners).
   */
  targetRoles?: readonly string[]

  /**
   * Why the actor is impersonating (e.g. a support ticket reference). Required
   * and recorded in the audit trail; an empty or whitespace-only reason is
   * refused.
   */
  reason: string

  /**
   * Requested session length in seconds. Providers apply their default when
   * omitted and refuse values above their maximum.
   */
  ttlSeconds?: number

  /** IP address of the request that starts the session, for the audit trail. */
  ipAddress?: string

  /** User agent of the request that starts the session, for the audit trail. */
  userAgent?: string

  /**
   * Id of the impersonation session the current request already runs under,
   * if any. Pass it on every start call: providers refuse to start a session
   * from inside another one (no nested impersonation).
   */
  currentImpersonationSessionId?: string
}

/**
 * A view of one impersonation session. Never contains the session token or
 * its hash.
 */
export interface ImpersonationSession {
  /** Unique session id. Not a secret: use it to end or look up the session. */
  id: string

  /** Id of the user who is impersonating. */
  actorId: string

  /** Id of the user being impersonated. */
  targetUserId: string

  /** The recorded justification for the session. */
  reason: string

  /** When the session started (ISO 8601). */
  startedAt: string

  /** When the session stops being valid (ISO 8601). */
  expiresAt: string

  /** When the session ended or expired (ISO 8601), or `null`/absent while it is open. */
  endedAt?: string | null

  /** Who ended the session, when it was ended explicitly; `null`/absent otherwise. */
  endedBy?: string | null

  /** `true` while the session has neither ended nor expired. */
  active: boolean
}

/**
 * The result of starting an impersonation session.
 */
export interface StartedImpersonation {
  /** The new session. */
  session: ImpersonationSession

  /**
   * The bearer token for the session. Returned exactly once and never stored
   * by the provider in plain form: hand it to the actor's client (an
   * `HttpOnly`, `Secure`, `SameSite` cookie is the safest place) and never
   * log it.
   */
  token: string
}

/**
 * Audit actions impersonation providers record.
 *
 * - `impersonation.start` — a session started.
 * - `impersonation.end` — a session was ended before it expired.
 * - `impersonation.expire` — a session ran out its time.
 * - `impersonation.deny` — a start attempt was refused by policy.
 */
export type ImpersonationAuditAction =
  'impersonation.start' | 'impersonation.end' | 'impersonation.expire' | 'impersonation.deny'

/**
 * Machine-readable reasons an impersonation call is refused.
 *
 * - `invalid_request` — a malformed id or parameter.
 * - `reason_required` — the reason is missing, empty or whitespace only.
 * - `reason_too_long` — the reason exceeds the provider's limit.
 * - `invalid_ttl` — `ttlSeconds` is not a positive whole number within the maximum.
 * - `roles_required` — the server did not pass the roles the provider must check
 *   (a bug in the calling route, not in the request).
 * - `self_impersonation` — the actor tried to impersonate themselves.
 * - `nested_impersonation` — the request already runs under an impersonation session,
 *   or the actor is currently being impersonated.
 * - `protected_target` — the target holds a protected role (admin, owner, …).
 * - `actor_not_allowed` — the actor holds no role that may impersonate.
 * - `audit_unavailable` — the start could not be recorded in the audit trail, so it
 *   was refused.
 */
export type ImpersonationErrorCode =
  | 'invalid_request'
  | 'reason_required'
  | 'reason_too_long'
  | 'invalid_ttl'
  | 'roles_required'
  | 'self_impersonation'
  | 'nested_impersonation'
  | 'protected_target'
  | 'actor_not_allowed'
  | 'audit_unavailable'

/**
 * Impersonation provider interface. Bond packages implement it; application
 * code calls it through the core's convenience functions.
 */
export interface ImpersonationProvider {
  /** Provider name (e.g. `default`). */
  readonly name: string

  /**
   * Starts an impersonation session after enforcing the provider's policy.
   *
   * @param params - The actor, the target, the reason and request metadata.
   * @returns The new session and its one-time bearer token.
   * @throws {ImpersonationError} When the request is malformed or refused by policy.
   */
  start(params: StartImpersonationParams): Promise<StartedImpersonation>

  /**
   * Resolves a bearer token to its session. Call it on every request that
   * carries an impersonation token.
   *
   * @param token - The token returned by `start()`.
   * @returns The active session, or `null` when the token is unknown, malformed,
   *   tampered with, ended or expired.
   */
  verify(token: string): Promise<ImpersonationSession | null>

  /**
   * Ends a session. Ending is idempotent.
   *
   * @param sessionId - The session id (`session.id`).
   * @param endedBy - Id of the user who ended it (defaults to the session's actor in audit records).
   * @returns The ended session, or `null` when no open session has that id.
   */
  end(sessionId: string, endedBy?: string): Promise<ImpersonationSession | null>

  /**
   * Lists sessions that are currently active.
   *
   * @param actorId - Only list sessions started by this actor.
   * @returns The active sessions.
   */
  listActive(actorId?: string): Promise<ImpersonationSession[]>
}
