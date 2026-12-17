/**
 * The default impersonation provider.
 *
 * Enforces the impersonation policy (justified, never self, never nested,
 * never a privileged target, only allowed actors, short sessions), issues
 * 256-bit tokens stored only as SHA-256 hashes, and records every start,
 * end, expiry and denied attempt in the audit trail.
 *
 * @module
 */

import { getLogger } from '@molecule/api-bond'
import type {
  ImpersonationErrorCode,
  ImpersonationProvider,
  ImpersonationSession,
  StartedImpersonation,
  StartImpersonationParams,
} from '@molecule/api-impersonation'
import { ImpersonationError } from '@molecule/api-impersonation'

import { resolveAuditSink } from './audit.js'
import { createMemorySessionStore } from './memory-store.js'
import { issueToken, parseTokenSessionId, SESSION_ID_PATTERN, tokenMatchesHash } from './token.js'
import type {
  DefaultImpersonationOptions,
  ImpersonationAuditDetails,
  ImpersonationAuditEntry,
  ImpersonationAuditSink,
  ImpersonationSessionRecord,
  ImpersonationSessionStore,
} from './types.js'

/** Session length when none is requested: 30 minutes. */
export const DEFAULT_TTL_SECONDS = 30 * 60

/** Hard ceiling on any session length: 2 hours. `maxTtlSeconds` can lower it, never raise it. */
export const MAX_TTL_SECONDS = 2 * 60 * 60

/** Target roles that can never be impersonated unless `protectedRoles` says otherwise. */
export const DEFAULT_PROTECTED_ROLES: readonly string[] = Object.freeze([
  'admin',
  'superadmin',
  'owner',
])

/** Actor roles allowed to impersonate unless `allowedActorRoles` says otherwise. */
export const DEFAULT_ALLOWED_ACTOR_ROLES: readonly string[] = Object.freeze([
  'admin',
  'superadmin',
  'owner',
  'support',
])

/** Longest accepted reason, in characters (after trimming). */
export const MAX_REASON_LENGTH = 1000

/** Longest accepted user id, in characters. */
export const MAX_ID_LENGTH = 256

/** Longest stored IP address; longer values are cut. */
const MAX_IP_LENGTH = 128

/** Longest stored user agent; longer values are cut. */
const MAX_USER_AGENT_LENGTH = 512

const LOG_PREFIX = '[@molecule/api-impersonation-default]'

interface ResolvedOptions {
  protectedRoles: ReadonlySet<string>
  allowedActorRoles: ReadonlySet<string>
  defaultTtlSeconds: number
  maxTtlSeconds: number
  store: ImpersonationSessionStore
  audit: ImpersonationAuditSink | false | undefined
  requireAudit: boolean
  now: () => Date
}

/** Request context carried into denial audit entries. */
interface AttemptContext {
  actorId: string
  targetUserId: string
  reason: string
  ip: string | null
  userAgent: string | null
}

const isValidId = (value: unknown): value is string => {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    value.trim() === value
  )
}

const requireId = (value: unknown, field: string): string => {
  if (!isValidId(value)) {
    throw new ImpersonationError(
      'invalid_request',
      `${field} must be a non-empty string of at most ${MAX_ID_LENGTH} characters with no leading or trailing whitespace.`,
    )
  }
  return value
}

const normalizeRoles = (roles: readonly string[]): Set<string> => {
  const normalized = new Set<string>()
  for (const role of roles) {
    const value = role.trim().toLowerCase()
    if (value !== '') normalized.add(value)
  }
  return normalized
}

const isRoleList = (value: unknown): value is readonly string[] => {
  return Array.isArray(value) && value.every((role) => typeof role === 'string')
}

const configRoles = (
  value: readonly string[] | undefined,
  fallback: readonly string[],
  field: string,
): Set<string> => {
  const roles = value ?? fallback
  if (!isRoleList(roles)) {
    throw new TypeError(`${LOG_PREFIX} ${field} must be an array of role names.`)
  }
  return normalizeRoles(roles)
}

const requestRoles = (
  value: unknown,
  field: 'actorRoles' | 'targetRoles',
  why: string,
): Set<string> => {
  if (!isRoleList(value)) {
    throw new ImpersonationError(
      'roles_required',
      `Pass ${field} to start(): an array of role names read from your user store on the server (never from the request body). ${why}`,
    )
  }
  return normalizeRoles(value)
}

const hasAny = (roles: ReadonlySet<string>, wanted: ReadonlySet<string>): boolean => {
  for (const role of roles) {
    if (wanted.has(role)) return true
  }
  return false
}

const truncate = (text: string, max: number): string => {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  // Never leave half of a surrogate pair at the end.
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

const optionalText = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = truncate(value.trim(), max)
  return trimmed === '' ? null : trimmed
}

const isPositiveInteger = (value: unknown, max: number): value is number => {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
}

const isSessionStore = (value: unknown): value is ImpersonationSessionStore => {
  if (typeof value !== 'object' || value === null) return false
  const store = value as Record<string, unknown>
  return (
    typeof store.insert === 'function' &&
    typeof store.findById === 'function' &&
    typeof store.markEnded === 'function' &&
    typeof store.listOpen === 'function'
  )
}

const resolveOptions = (options: DefaultImpersonationOptions): ResolvedOptions => {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(`${LOG_PREFIX} createProvider() options must be an object.`)
  }

  const maxTtlSeconds = options.maxTtlSeconds ?? MAX_TTL_SECONDS
  if (!isPositiveInteger(maxTtlSeconds, MAX_TTL_SECONDS)) {
    throw new RangeError(
      `${LOG_PREFIX} maxTtlSeconds must be a whole number of seconds from 1 to ${MAX_TTL_SECONDS} (2 hours).`,
    )
  }

  const defaultTtlSeconds =
    options.defaultTtlSeconds ?? Math.min(DEFAULT_TTL_SECONDS, maxTtlSeconds)
  if (!isPositiveInteger(defaultTtlSeconds, maxTtlSeconds)) {
    throw new RangeError(
      `${LOG_PREFIX} defaultTtlSeconds must be a whole number of seconds from 1 to maxTtlSeconds (${maxTtlSeconds}).`,
    )
  }

  const store = options.store ?? createMemorySessionStore()
  if (!isSessionStore(store)) {
    throw new TypeError(
      `${LOG_PREFIX} store must implement insert, findById, markEnded and listOpen.`,
    )
  }

  const audit = options.audit
  if (audit !== undefined && audit !== false && typeof audit !== 'function') {
    throw new TypeError(`${LOG_PREFIX} audit must be a function or false.`)
  }

  const requireAudit = options.requireAudit ?? false
  if (typeof requireAudit !== 'boolean') {
    throw new TypeError(`${LOG_PREFIX} requireAudit must be a boolean.`)
  }
  if (requireAudit && audit === false) {
    throw new TypeError(`${LOG_PREFIX} requireAudit cannot be combined with audit: false.`)
  }

  const now = options.now ?? ((): Date => new Date())
  if (typeof now !== 'function') {
    throw new TypeError(`${LOG_PREFIX} now must be a function returning a Date.`)
  }

  return {
    protectedRoles: configRoles(options.protectedRoles, DEFAULT_PROTECTED_ROLES, 'protectedRoles'),
    allowedActorRoles: configRoles(
      options.allowedActorRoles,
      DEFAULT_ALLOWED_ACTOR_ROLES,
      'allowedActorRoles',
    ),
    defaultTtlSeconds,
    maxTtlSeconds,
    store,
    audit,
    requireAudit,
    now,
  }
}

const toSession = (record: ImpersonationSessionRecord, active: boolean): ImpersonationSession => {
  return {
    id: record.id,
    actorId: record.actorId,
    targetUserId: record.targetUserId,
    reason: record.reason,
    startedAt: record.startedAt,
    expiresAt: record.expiresAt,
    endedAt: record.endedAt,
    endedBy: record.endedBy,
    active,
  }
}

const sessionDetails = (record: ImpersonationSessionRecord): ImpersonationAuditDetails => {
  return {
    sessionId: record.id,
    actorId: record.actorId,
    targetUserId: record.targetUserId,
    reason: record.reason,
    startedAt: record.startedAt,
    expiresAt: record.expiresAt,
  }
}

const requestMeta = (
  ip: string | null,
  userAgent: string | null,
): Pick<ImpersonationAuditEntry, 'ip' | 'userAgent'> => {
  return {
    ...(ip !== null ? { ip } : {}),
    ...(userAgent !== null ? { userAgent } : {}),
  }
}

/**
 * Creates an impersonation provider.
 *
 * @param options - Policy, session store, audit and clock options.
 * @returns An `ImpersonationProvider` to pass to `setProvider()` from `@molecule/api-impersonation`.
 * @throws {TypeError | RangeError} When an option is invalid (e.g. `maxTtlSeconds` above 2 hours).
 */
export const createProvider = (
  options: DefaultImpersonationOptions = {},
): ImpersonationProvider => {
  const config = resolveOptions(options)
  const { store } = config

  const currentTime = (): number => {
    const ms = config.now().getTime()
    if (!Number.isFinite(ms)) {
      throw new Error(`${LOG_PREFIX} The clock (now option) returned an invalid date.`)
    }
    return ms
  }

  const isExpired = (record: ImpersonationSessionRecord, nowMs: number): boolean => {
    const expiresAt = Date.parse(record.expiresAt)
    // An unreadable expiry fails closed: the session is treated as expired.
    return !Number.isFinite(expiresAt) || expiresAt <= nowMs
  }

  const recordBestEffort = async (entry: ImpersonationAuditEntry): Promise<void> => {
    const sink = resolveAuditSink(config.audit)
    if (!sink) return
    try {
      await sink(entry)
    } catch (error) {
      getLogger().error(
        `${LOG_PREFIX} Could not record the ${entry.action} audit entry for session ${entry.details.sessionId ?? '(none)'}.`,
        error,
      )
    }
  }

  const closeExpired = async (
    record: ImpersonationSessionRecord,
    nowMs: number,
  ): Promise<ImpersonationSessionRecord | null> => {
    const endedAt = Number.isFinite(Date.parse(record.expiresAt))
      ? record.expiresAt
      : new Date(nowMs).toISOString()
    const ended = await store.markEnded(record.id, endedAt, null)
    if (!ended) return null
    await recordBestEffort({
      actor: ended.actorId,
      action: 'impersonation.expire',
      resource: 'user',
      resourceId: ended.targetUserId,
      details: { ...sessionDetails(ended), endedAt },
    })
    return ended
  }

  const closeAllExpired = async (nowMs: number): Promise<void> => {
    const open = await store.listOpen()
    for (const record of open) {
      if (record.endedAt === null && isExpired(record, nowMs)) {
        await closeExpired(record, nowMs)
      }
    }
  }

  const deny = async (
    code: ImpersonationErrorCode,
    message: string,
    attempt: AttemptContext,
  ): Promise<never> => {
    await recordBestEffort({
      actor: attempt.actorId,
      action: 'impersonation.deny',
      resource: 'user',
      resourceId: attempt.targetUserId,
      details: {
        actorId: attempt.actorId,
        targetUserId: attempt.targetUserId,
        reason: attempt.reason,
        code,
      },
      ...requestMeta(attempt.ip, attempt.userAgent),
    })
    throw new ImpersonationError(code, message)
  }

  const start = async (params: StartImpersonationParams): Promise<StartedImpersonation> => {
    if (typeof params !== 'object' || params === null) {
      throw new ImpersonationError('invalid_request', 'start() needs a params object.')
    }
    const actorId = requireId(params.actorId, 'actorId')
    const targetUserId = requireId(params.targetUserId, 'targetUserId')

    const reason = typeof params.reason === 'string' ? params.reason.trim() : ''
    if (reason === '') {
      throw new ImpersonationError(
        'reason_required',
        'Give a reason for impersonating (e.g. a support ticket reference); it is recorded in the audit trail.',
      )
    }
    if (reason.length > MAX_REASON_LENGTH) {
      throw new ImpersonationError(
        'reason_too_long',
        `The reason must be at most ${MAX_REASON_LENGTH} characters.`,
      )
    }

    const ttlSeconds = params.ttlSeconds ?? config.defaultTtlSeconds
    if (!isPositiveInteger(ttlSeconds, config.maxTtlSeconds)) {
      throw new ImpersonationError(
        'invalid_ttl',
        `ttlSeconds must be a whole number of seconds from 1 to ${config.maxTtlSeconds}.`,
      )
    }

    const currentSessionId: unknown = params.currentImpersonationSessionId
    if (
      currentSessionId !== undefined &&
      currentSessionId !== null &&
      typeof currentSessionId !== 'string'
    ) {
      throw new ImpersonationError(
        'invalid_request',
        'currentImpersonationSessionId must be the id of the session the request runs under, or omitted.',
      )
    }

    const actorRoles =
      config.allowedActorRoles.size > 0
        ? requestRoles(
            params.actorRoles,
            'actorRoles',
            'Only actors holding an allowed role may impersonate.',
          )
        : null
    const targetRoles =
      config.protectedRoles.size > 0
        ? requestRoles(
            params.targetRoles,
            'targetRoles',
            'Privileged accounts (admins, owners) must never be impersonated.',
          )
        : null

    const attempt: AttemptContext = {
      actorId,
      targetUserId,
      reason,
      ip: optionalText(params.ipAddress, MAX_IP_LENGTH),
      userAgent: optionalText(params.userAgent, MAX_USER_AGENT_LENGTH),
    }

    if (actorId === targetUserId) {
      return deny('self_impersonation', 'You cannot impersonate yourself.', attempt)
    }
    if (typeof currentSessionId === 'string' && currentSessionId !== '') {
      return deny(
        'nested_impersonation',
        'This request already runs under an impersonation session. End it before starting another.',
        attempt,
      )
    }
    if (actorRoles && !hasAny(actorRoles, config.allowedActorRoles)) {
      return deny(
        'actor_not_allowed',
        `Only users with one of these roles may impersonate: ${[...config.allowedActorRoles].join(', ')}.`,
        attempt,
      )
    }
    if (targetRoles && hasAny(targetRoles, config.protectedRoles)) {
      return deny(
        'protected_target',
        'This user holds a protected role and cannot be impersonated.',
        attempt,
      )
    }

    const nowMs = currentTime()
    await closeAllExpired(nowMs)

    // Defense in depth for nesting: refuse an actor who is being impersonated right
    // now, even when the route forgot to pass currentImpersonationSessionId.
    const actorAsTarget = await store.listOpen({ targetUserId: actorId })
    if (
      actorAsTarget.some(
        (record) =>
          record.targetUserId === actorId && record.endedAt === null && !isExpired(record, nowMs),
      )
    ) {
      return deny(
        'nested_impersonation',
        'This account is being impersonated right now, so it cannot start an impersonation.',
        attempt,
      )
    }

    const sink = resolveAuditSink(config.audit)
    if (!sink && config.requireAudit) {
      throw new ImpersonationError(
        'audit_unavailable',
        'requireAudit is on, but no audit provider is bonded and no audit function was given, so impersonation is refused.',
      )
    }

    const { sessionId, token, tokenHash } = issueToken()
    const startedAt = new Date(nowMs).toISOString()
    const record: ImpersonationSessionRecord = {
      id: sessionId,
      actorId,
      targetUserId,
      reason,
      startedAt,
      expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
      endedAt: null,
      endedBy: null,
      tokenHash,
      ipAddress: attempt.ip,
      userAgent: attempt.userAgent,
    }
    await store.insert(record)

    if (sink) {
      try {
        await sink({
          actor: actorId,
          action: 'impersonation.start',
          resource: 'user',
          resourceId: targetUserId,
          details: sessionDetails(record),
          ...requestMeta(attempt.ip, attempt.userAgent),
        })
      } catch (error) {
        // An impersonation that is not in the audit trail must not exist.
        try {
          await store.markEnded(record.id, startedAt, null)
        } catch (rollbackError) {
          getLogger().error(
            `${LOG_PREFIX} Could not close session ${record.id} after its audit entry failed; its token was never returned.`,
            rollbackError,
          )
        }
        throw new ImpersonationError(
          'audit_unavailable',
          'The impersonation could not be recorded in the audit trail, so it was not started.',
          { cause: error },
        )
      }
    }

    return { session: toSession(record, true), token }
  }

  const verify = async (token: string): Promise<ImpersonationSession | null> => {
    const sessionId = parseTokenSessionId(token)
    if (sessionId === null) return null
    const record = await store.findById(sessionId)
    if (!record || !tokenMatchesHash(token, record.tokenHash)) return null
    if (record.endedAt !== null) return null
    const nowMs = currentTime()
    if (isExpired(record, nowMs)) {
      await closeExpired(record, nowMs)
      return null
    }
    return toSession(record, true)
  }

  const end = async (sessionId: string, endedBy?: string): Promise<ImpersonationSession | null> => {
    if (endedBy !== undefined && endedBy !== null && !isValidId(endedBy)) {
      throw new ImpersonationError(
        'invalid_request',
        `endedBy must be a user id: a non-empty string of at most ${MAX_ID_LENGTH} characters.`,
      )
    }
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return null
    const record = await store.findById(sessionId)
    if (!record || record.endedAt !== null) return null

    const nowMs = currentTime()
    if (isExpired(record, nowMs)) {
      const expired = await closeExpired(record, nowMs)
      return expired ? toSession(expired, false) : null
    }

    const endedAt = new Date(nowMs).toISOString()
    const ended = await store.markEnded(sessionId, endedAt, endedBy ?? null)
    if (!ended) return null
    await recordBestEffort({
      actor: ended.endedBy ?? ended.actorId,
      action: 'impersonation.end',
      resource: 'user',
      resourceId: ended.targetUserId,
      details: { ...sessionDetails(ended), endedAt, endedBy: ended.endedBy },
    })
    return toSession(ended, false)
  }

  const listActive = async (actorId?: string): Promise<ImpersonationSession[]> => {
    if (actorId !== undefined && !isValidId(actorId)) {
      throw new ImpersonationError(
        'invalid_request',
        `actorId must be a non-empty string of at most ${MAX_ID_LENGTH} characters.`,
      )
    }
    const nowMs = currentTime()
    const open = await store.listOpen(actorId === undefined ? {} : { actorId })
    const active: ImpersonationSession[] = []
    for (const record of open) {
      if (record.endedAt !== null) continue
      if (actorId !== undefined && record.actorId !== actorId) continue
      if (isExpired(record, nowMs)) {
        await closeExpired(record, nowMs)
      } else {
        active.push(toSession(record, true))
      }
    }
    return active.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  }

  return { name: 'default', start, verify, end, listActive }
}

/**
 * The default impersonation provider with default options and an in-memory
 * session store. Pass it to `setProvider()` from `@molecule/api-impersonation`.
 */
export const provider: ImpersonationProvider = createProvider()
