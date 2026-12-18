/**
 * SQL database-backed implementation of {@link RateLimitProvider}.
 *
 * Persists fixed-window rate-limit buckets — including each bucket's own `windowMs`
 * and `max` — in a SQL table via `@molecule/api-database`. Designed for multi-instance
 * deployments that already share PostgreSQL without requiring Redis, while degrading
 * cleanly on SQLite, MySQL, and mock pools.
 *
 * @module
 */

import './browser-guard.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import {
  type DatabasePool,
  type DatabaseTransaction,
  getActiveTransaction,
  getPool,
  hasPool,
  withTransaction,
} from '@molecule/api-database'
import type {
  RateLimitConsumeOptions,
  RateLimitOptions,
  RateLimitResult,
} from '@molecule/api-rate-limit'

import type {
  DatabaseBucket,
  DatabaseRateLimitFailMode,
  DatabaseRateLimitOptions,
  DatabaseRateLimitProvider,
} from './types.js'

/** Bonded logger (falls back to console) for surfacing backend failures and prune warnings. */
const logger = getLogger()

/** Default window: 60 seconds. */
const DEFAULT_WINDOW_MS = 60_000

/** Default max requests per window. */
const DEFAULT_MAX = 100

/** Default backing SQL table name. */
const DEFAULT_TABLE_NAME = 'rateLimits'

/** Default interval between lazy expired-row pruning passes: 60 seconds. */
const DEFAULT_PRUNE_INTERVAL_MS = 60_000

/** Strict SQL identifier allowlist to prevent SQL injection through `tableName`. */
const SAFE_TABLE_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/

/** Savepoint identifier used while probing PostgreSQL advisory locks. */
const SAVEPOINT_NAME = 'mol_rate_limit_lock'

/** Pools known not to support PostgreSQL `pg_advisory_xact_lock`, probed at most once per pool. */
const nonPostgresPools = new WeakSet<object>()

/** Per-pool in-process keyed async mutex tails for non-PostgreSQL and same-process serialization. */
const poolLockTails = new WeakMap<object, Map<string, Promise<void>>>()

/** Minimal query executor shared by pools and transactions. */
type QueryRunner = Pick<DatabasePool, 'query'>

/** Raw database row shape returned by `SELECT` on the rate-limits table. */
interface RateLimitRow {
  consumed: number | string | bigint
  windowStart: number | string | bigint
  windowMs: number | string | bigint
  max: number | string | bigint
  expiresAt: number | string | bigint
}

/**
 * Validates that a SQL table name contains only safe unquoted identifier characters.
 *
 * @param tableName - Candidate SQL table name.
 * @returns The validated table name.
 * @throws {RangeError} If `tableName` does not match `/^[a-zA-Z_][a-zA-Z0-9_]*$/`.
 */
function validateTableName(tableName: string): string {
  if (!SAFE_TABLE_NAME_RE.test(tableName)) {
    throw new RangeError(
      `Invalid rate limit tableName "${tableName}": must match /^[a-zA-Z_][a-zA-Z0-9_]*$/.`,
    )
  }
  return tableName
}

/**
 * Generates idempotent SQL DDL for the rate-limits table and expiration index.
 *
 * @param tableName - Table name (defaults to `'rateLimits'`).
 * @returns `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` statements.
 * @throws {RangeError} If `tableName` does not match `/^[a-zA-Z_][a-zA-Z0-9_]*$/`.
 */
export function getRateLimitsMigrationSql(tableName = DEFAULT_TABLE_NAME): string {
  const safeTable = validateTableName(tableName)
  return `CREATE TABLE IF NOT EXISTS "${safeTable}" (
  "key" text PRIMARY KEY NOT NULL,
  "consumed" integer NOT NULL DEFAULT 0,
  "windowStart" bigint NOT NULL,
  "windowMs" integer NOT NULL,
  "max" integer NOT NULL,
  "expiresAt" bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS "${safeTable}_expiresAt_index" ON "${safeTable}" ("expiresAt");`
}

/**
 * Default SQL migration DDL for the `"rateLimits"` table and expiration index.
 */
export const RATE_LIMITS_MIGRATION_SQL = getRateLimitsMigrationSql()

/**
 * Pure-JS IPv4 validator (strict dotted-decimal, no leading zeroes except `'0'`).
 * Avoids `node:net` so IP normalization stays portable across runtimes.
 */
const isIpv4 = (raw: string): boolean => {
  const parts = raw.split('.')
  if (parts.length !== 4) return false
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false
    if (Number(part) > 255) return false
  }
  return true
}

/**
 * Parses an IPv6 literal (including `::` compression and trailing embedded IPv4)
 * into eight 16-bit numeric groups.
 *
 * @param raw - Raw IPv6 address string without brackets or zone index.
 * @returns Eight 16-bit groups, or `null` when malformed.
 */
const parseIpv6Groups = (raw: string): number[] | null => {
  const halves = raw.split('::')
  if (halves.length > 2) return null
  const expandSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? ''
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const octets = token.split('.').map(Number)
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null
        }
        out.push((octets[0] << 8) | octets[1])
        out.push((octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }
  const left = expandSide(halves[0] ?? '')
  const right = halves.length === 2 ? expandSide(halves[1] ?? '') : []
  if (!left || !right) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 0) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

/**
 * Detects whether a bare literal (no brackets or `%zone`) is IPv4 (`4`), IPv6
 * (`6`), or not an IP literal (`0`).
 */
const detectIpVersion = (bare: string): 0 | 4 | 6 => {
  if (isIpv4(bare)) return 4
  if (bare.includes(':') && parseIpv6Groups(bare) !== null) return 6
  return 0
}

/**
 * Normalizes a client IP address for rate-limit bucketing:
 * - Strips surrounding `[...]` brackets and IPv6 `%zone` suffixes.
 * - Collapses IPv4-mapped IPv6 addresses (`::ffff:192.0.2.1`) to dotted IPv4.
 * - Masks public/ULA IPv6 addresses to their `/64` prefix (`g0:g1:g2:g3::/64`)
 *   so rotating interface identifiers cannot bypass IP ceilings.
 * - Leaves IPv4 addresses and non-IP strings unchanged.
 *
 * @param raw - Candidate IP literal.
 * @returns Normalized IP key segment.
 */
export const normalizeRateLimitIp = (raw: string): string => {
  const trimmed = raw.trim()
  const bare = (trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed)
    .replace(/%.*$/, '')
    .toLowerCase()
  const kind = detectIpVersion(bare)
  if (kind === 4) return bare
  if (kind !== 6) return raw
  const groups = parseIpv6Groups(bare)
  if (!groups || groups.length !== 8) return bare
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`
  }
  return `${g0.toString(16)}:${g1.toString(16)}:${g2.toString(16)}:${g3.toString(16)}::/64`
}

/**
 * Normalizes trailing IP segments inside IP-keyed rate-limit keys
 * (`*:ip:<addr>`, `webhook:<name>:<addr>`, or standalone IP literals).
 *
 * @param rawKey - Unprefixed caller key.
 * @returns Key with any IPv6 / IPv4-mapped IP segment normalized.
 */
const normalizeBucketKey = (rawKey: string): string => {
  const ipTag = /^(.*?:ip:)(.+)$/.exec(rawKey)
  if (ipTag?.[1] && ipTag[2]) {
    return `${ipTag[1]}${normalizeRateLimitIp(ipTag[2])}`
  }
  const webhookTag = /^(webhook:[^:]+:)(.+)$/.exec(rawKey)
  if (webhookTag?.[1] && webhookTag[2]) {
    return `${webhookTag[1]}${normalizeRateLimitIp(webhookTag[2])}`
  }
  const bare = (rawKey.startsWith('[') && rawKey.endsWith(']') ? rawKey.slice(1, -1) : rawKey)
    .replace(/%.*$/, '')
    .toLowerCase()
  if (detectIpVersion(bare) !== 0) {
    return normalizeRateLimitIp(rawKey)
  }
  return rawKey
}

/**
 * Detects transient/operational database errors (deadlocks, lock timeouts, canceled queries,
 * connection drops, resource exhaustion) that must NOT permanently cache a PostgreSQL pool as
 * non-PostgreSQL.
 *
 * @param error - The error thrown while probing or acquiring `pg_advisory_xact_lock`.
 * @returns `true` if the error looks transient/operational rather than an unsupported SQL dialect.
 */
function isTransientLockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; message?: unknown }
  const code = err.code !== undefined ? String(err.code) : ''
  if (
    code.startsWith('40') ||
    code.startsWith('53') ||
    code.startsWith('55') ||
    code.startsWith('57') ||
    code.startsWith('08') ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE'
  ) {
    return true
  }
  const message = typeof err.message === 'string' ? err.message : ''
  return /deadlock|lock timeout|canceling statement|terminating connection|connection (?:ended|closed|lost|terminated|refused|reset)|ECONNREFUSED|ECONNRESET|ETIMEDOUT|timed out/i.test(
    message,
  )
}

/**
 * Serializes `fn` per key within the current process using a FIFO async mutex scoped to `pool`.
 * Idle key entries are deleted as soon as the last queued caller completes.
 *
 * @param pool - The database pool whose operations are being serialized.
 * @param lockKey - Composite table + bucket key to serialize on.
 * @param fn - Async work to execute exclusively for `lockKey`.
 * @returns What `fn` resolves to.
 */
async function withInProcessKeyLock<T>(
  pool: DatabasePool,
  lockKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  let tails = poolLockTails.get(pool)
  if (!tails) {
    tails = new Map<string, Promise<void>>()
    poolLockTails.set(pool, tails)
  }

  const prev = tails.get(lockKey) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => gate)
  tails.set(lockKey, tail)

  await prev
  try {
    return await fn()
  } finally {
    release()
    if (tails.get(lockKey) === tail) {
      tails.delete(lockKey)
    }
  }
}

/**
 * Best-effort acquires a PostgreSQL transaction-scoped advisory lock (`pg_advisory_xact_lock`)
 * inside a `SAVEPOINT` so non-PostgreSQL pools (SQLite, MySQL, custom test pools) roll back
 * cleanly to the savepoint and are remembered in {@link nonPostgresPools} without breaking the
 * enclosing transaction. Transient lock/connection errors are rethrown and never cached.
 *
 * @param pool - Backing database pool (used as the non-PostgreSQL cache key).
 * @param tx - Active database transaction.
 * @param fullKey - Resolved rate-limit bucket key.
 */
async function acquireAdvisoryLock(
  pool: DatabasePool,
  tx: DatabaseTransaction,
  fullKey: string,
): Promise<void> {
  if (typeof tx.query !== 'function' || nonPostgresPools.has(pool)) {
    return
  }

  try {
    await tx.query(`SAVEPOINT ${SAVEPOINT_NAME}`)
    try {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `molecule:ratelimit:${fullKey}`,
      ])
      await tx.query(`RELEASE SAVEPOINT ${SAVEPOINT_NAME}`)
    } catch (lockError) {
      try {
        await tx.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT_NAME}`)
        await tx.query(`RELEASE SAVEPOINT ${SAVEPOINT_NAME}`)
      } catch (_rollbackError) {
        // Intentional noop — dialect or mock pool does not support SAVEPOINT rollback/release.
      }
      if (isTransientLockError(lockError)) {
        throw lockError
      }
      nonPostgresPools.add(pool)
    }
  } catch (savepointError) {
    if (isTransientLockError(savepointError)) {
      throw savepointError
    }
    nonPostgresPools.add(pool)
  }
}

/**
 * Validates and converts a raw SQL row into a typed {@link DatabaseBucket}.
 *
 * @param row - Raw row returned by the database driver (PostgreSQL returns `bigint` as strings).
 * @returns Parsed {@link DatabaseBucket}.
 * @throws {Error} If any numeric column is missing, non-integer, or out of range.
 */
function parseBucketRow(row: RateLimitRow): DatabaseBucket {
  const consumed = Number(row.consumed)
  const windowStart = Number(row.windowStart)
  const windowMs = Number(row.windowMs)
  const max = Number(row.max)
  const expiresAt = Number(row.expiresAt)
  if (
    !Number.isSafeInteger(consumed) ||
    consumed < 0 ||
    !Number.isSafeInteger(windowStart) ||
    !Number.isSafeInteger(windowMs) ||
    windowMs <= 0 ||
    !Number.isSafeInteger(max) ||
    max < 0 ||
    !Number.isSafeInteger(expiresAt)
  ) {
    throw new Error('Invalid rate-limit bucket row returned by database')
  }
  return { consumed, windowStart, windowMs, max, expiresAt }
}

/**
 * Validates rate-limit `windowMs` and `max` limits.
 *
 * @param windowMs - Window length in milliseconds.
 * @param max - Maximum tokens allowed in the window.
 * @throws {RangeError} If `windowMs` is not a positive safe integer or `max` is not a nonnegative safe integer.
 */
function assertValidLimits(windowMs: number, max: number): void {
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0 || !Number.isSafeInteger(max) || max < 0) {
    throw new RangeError(
      'Rate limit windowMs must be a positive safe integer and max a nonnegative safe integer',
    )
  }
}

/**
 * Builds a {@link RateLimitResult} from bucket state and current timestamp.
 *
 * @param consumed - Number of tokens consumed in the active window.
 * @param windowStart - Start timestamp (ms) of the active window.
 * @param windowMs - Window duration (ms).
 * @param max - Maximum requests allowed in the window.
 * @param allowed - Whether the operation was admitted.
 * @param now - Current timestamp (ms).
 * @returns Populated {@link RateLimitResult}.
 */
function buildResult(
  consumed: number,
  windowStart: number,
  windowMs: number,
  max: number,
  allowed: boolean,
  now: number,
): RateLimitResult {
  const remaining = Math.max(0, max - consumed)
  const resetAt = new Date(windowStart + windowMs)
  const result: RateLimitResult = {
    allowed,
    remaining,
    total: max,
    resetAt,
  }

  if (!allowed) {
    result.retryAfter = Math.max(1, Math.ceil((resetAt.getTime() - now) / 1000))
  }

  return result
}

/**
 * Creates a SQL database-backed {@link DatabaseRateLimitProvider} using `@molecule/api-database`.
 *
 * Persists each bucket's `consumed`, `windowStart`, `windowMs`, `max`, and `expiresAt` in SQL so
 * per-route overrides survive across `check()`, `getRemaining()`, `refund()`, and multiple server
 * instances. Uses interactive transactions with best-effort PostgreSQL `pg_advisory_xact_lock`
 * (and safe in-process serialization fallback for non-PostgreSQL pools) to prevent concurrent
 * limit overshoot without deadlocking enclosing `withTransaction()` blocks.
 *
 * @param options - Optional pool, table name, default limits, fail mode, and pruning settings.
 * @returns A configured {@link DatabaseRateLimitProvider}.
 * @throws {RangeError} If `tableName`, `windowMs`, `max`, or `pruneIntervalMs` is invalid.
 */
export const createProvider = (
  options: DatabaseRateLimitOptions = {},
): DatabaseRateLimitProvider => {
  const explicitPool = options.pool
  const tableName = validateTableName(options.tableName ?? DEFAULT_TABLE_NAME)
  const explicitFailMode = options.failMode
  const pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS
  const normalizeIpv6 = options.normalizeIpv6Prefix ?? true

  if (!Number.isSafeInteger(pruneIntervalMs) || pruneIntervalMs < 0) {
    throw new RangeError('Rate limit pruneIntervalMs must be a nonnegative safe integer')
  }

  const initialWindowMs = options.windowMs ?? DEFAULT_WINDOW_MS
  const initialMax = options.max ?? DEFAULT_MAX
  assertValidLimits(initialWindowMs, initialMax)

  let config: RateLimitOptions = {
    windowMs: initialWindowMs,
    max: initialMax,
    ...(options.keyPrefix !== undefined ? { keyPrefix: options.keyPrefix } : {}),
  }

  let lastPruneAt: number | null = null
  let pruningInFlight = false

  const selectSql = `SELECT "consumed", "windowStart", "windowMs", "max", "expiresAt" FROM "${tableName}" WHERE "key" = $1`
  const upsertSql = `INSERT INTO "${tableName}" ("key", "consumed", "windowStart", "windowMs", "max", "expiresAt") VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT ("key") DO UPDATE SET "consumed" = EXCLUDED."consumed", "windowStart" = EXCLUDED."windowStart", "windowMs" = EXCLUDED."windowMs", "max" = EXCLUDED."max", "expiresAt" = EXCLUDED."expiresAt"`
  const updateConsumedSql = `UPDATE "${tableName}" SET "consumed" = $1 WHERE "key" = $2`
  const deleteKeySql = `DELETE FROM "${tableName}" WHERE "key" = $1`
  const pruneExpiredSql = `DELETE FROM "${tableName}" WHERE "expiresAt" <= $1`

  const resolveFailMode = (): DatabaseRateLimitFailMode =>
    (explicitFailMode ?? process.env.DATABASE_RATE_LIMIT_FAIL_MODE) === 'open' ? 'open' : 'closed'

  const resolvePool = (): DatabasePool => (explicitPool ? explicitPool : getPool())

  const isUsingBondedPool = (): boolean =>
    !explicitPool || (typeof hasPool === 'function' && hasPool() && getPool() === explicitPool)

  const resolveReadRunner = (pool: DatabasePool): QueryRunner => {
    const activeTx = typeof getActiveTransaction === 'function' ? getActiveTransaction() : undefined
    return activeTx && isUsingBondedPool() ? activeTx : pool
  }

  const normalizeKey = (rawKey: string): string =>
    normalizeIpv6 ? normalizeBucketKey(rawKey) : rawKey

  const resolveKey = (normalizedRawKey: string): string =>
    config.keyPrefix ? `${config.keyPrefix}:${normalizedRawKey}` : normalizedRawKey

  const reportOperationalError = (
    operation: string,
    error: unknown,
    failMode: DatabaseRateLimitFailMode,
  ): void => {
    trackBondFailure({ bond: 'rate-limit-database', operation, error })
    logger.error(
      `[api-rate-limit-database] Database error during ${operation}. Applying the ${failMode} failure policy.`,
      { error },
    )
  }

  const runInSerializedTransaction = async <T>(
    pool: DatabasePool,
    fullKey: string,
    fn: (runner: QueryRunner) => Promise<T>,
  ): Promise<T> => {
    const activeTx = typeof getActiveTransaction === 'function' ? getActiveTransaction() : undefined
    const usesBondedPool = isUsingBondedPool()

    // Already inside an enclosing withTransaction() on the same pool: never take
    // the in-process mutex (prevents AB-BA deadlocks) and never open a nested tx.
    if (activeTx && usesBondedPool) {
      await acquireAdvisoryLock(pool, activeTx, fullKey)
      return fn(activeTx)
    }

    const runBody = async (): Promise<T> => {
      if (typeof pool.transaction !== 'function') {
        return fn(pool)
      }

      if (usesBondedPool && typeof withTransaction === 'function') {
        return withTransaction(async () => {
          const tx = typeof getActiveTransaction === 'function' ? getActiveTransaction() : undefined
          if (tx) {
            await acquireAdvisoryLock(pool, tx, fullKey)
            return fn(tx)
          }
          return fn(pool)
        })
      }

      const tx = await pool.transaction()
      let result: T
      try {
        await acquireAdvisoryLock(pool, tx, fullKey)
        result = await fn(tx)
      } catch (error) {
        try {
          await tx.rollback()
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            'Database rate-limit transaction failed and so did rollback',
            { cause: rollbackError },
          )
        }
        throw error
      }
      await tx.commit()
      return result
    }

    // Never acquire the in-process mutex while any database transaction is active
    // on the current async context (avoids AB-BA deadlocks across lock hierarchies).
    if (activeTx) {
      return runBody()
    }

    return withInProcessKeyLock(pool, `${tableName}:${fullKey}`, runBody)
  }

  const pruneExpiredInternal = async (now: number): Promise<number> => {
    try {
      const pool = resolvePool()
      const runner = resolveReadRunner(pool)
      const result = await runner.query(pruneExpiredSql, [now])
      lastPruneAt = now
      return typeof result.rowCount === 'number' && result.rowCount > 0 ? result.rowCount : 0
    } catch (error) {
      trackBondFailure({ bond: 'rate-limit-database', operation: 'pruneExpired', error })
      logger.warn('[api-rate-limit-database] Failed to prune expired rate-limit rows.', { error })
      return 0
    }
  }

  const maybeLazyPrune = async (now: number): Promise<void> => {
    if (pruneIntervalMs <= 0 || pruningInFlight) return
    const activeTx = typeof getActiveTransaction === 'function' ? getActiveTransaction() : undefined
    if (activeTx) return
    if (lastPruneAt === null || now < lastPruneAt) {
      lastPruneAt = now
      return
    }
    if (now - lastPruneAt < pruneIntervalMs) return

    pruningInFlight = true
    lastPruneAt = now
    try {
      await pruneExpiredInternal(now)
    } finally {
      pruningInFlight = false
    }
  }

  return {
    async check(key: string): Promise<RateLimitResult> {
      const limits = config
      const now = Date.now()
      const fullKey = resolveKey(normalizeKey(key))

      try {
        const pool = resolvePool()
        const runner = resolveReadRunner(pool)
        const queryResult = await runner.query<RateLimitRow>(selectSql, [fullKey])
        const row = queryResult.rows[0]

        if (row) {
          const bucket = parseBucketRow(row)
          if (now - bucket.windowStart < bucket.windowMs) {
            const allowed = bucket.consumed < bucket.max
            return buildResult(
              bucket.consumed,
              bucket.windowStart,
              bucket.windowMs,
              bucket.max,
              allowed,
              now,
            )
          }
        }

        const allowed = limits.max > 0
        return buildResult(0, now, limits.windowMs, limits.max, allowed, now)
      } catch (error) {
        const failMode = resolveFailMode()
        reportOperationalError('check', error, failMode)
        if (failMode === 'open') {
          return buildResult(0, now, limits.windowMs, limits.max, limits.max > 0, now)
        }
        throw error
      }
    },

    async consume(
      key: string,
      cost = 1,
      consumeOptions?: RateLimitConsumeOptions,
    ): Promise<RateLimitResult> {
      if (!Number.isSafeInteger(cost) || cost <= 0) {
        throw new RangeError('Rate limit cost must be a positive safe integer')
      }

      const limits = config
      const configuredWindowMs = consumeOptions?.windowMs ?? limits.windowMs
      const configuredMax = consumeOptions?.max ?? limits.max
      assertValidLimits(configuredWindowMs, configuredMax)

      const fullKey = resolveKey(normalizeKey(key))
      let decisionNow = Date.now()

      try {
        const pool = resolvePool()
        const result = await runInSerializedTransaction(pool, fullKey, async (runner) => {
          const now = Date.now()
          decisionNow = now
          const queryResult = await runner.query<RateLimitRow>(selectSql, [fullKey])
          const row = queryResult.rows[0]
          const existing = row ? parseBucketRow(row) : null

          const effectiveWindowMs =
            consumeOptions?.windowMs ?? existing?.windowMs ?? configuredWindowMs
          const effectiveMax = consumeOptions?.max ?? existing?.max ?? configuredMax

          const isLive = existing !== null && now - existing.windowStart < effectiveWindowMs
          const baseConsumed = isLive ? existing.consumed : 0
          const windowStart = isLive ? existing.windowStart : now

          if (baseConsumed + cost > effectiveMax) {
            return buildResult(
              baseConsumed,
              windowStart,
              effectiveWindowMs,
              effectiveMax,
              false,
              now,
            )
          }

          const nextConsumed = baseConsumed + cost
          const nextExpiresAt = windowStart + effectiveWindowMs
          await runner.query(upsertSql, [
            fullKey,
            nextConsumed,
            windowStart,
            effectiveWindowMs,
            effectiveMax,
            nextExpiresAt,
          ])

          return buildResult(nextConsumed, windowStart, effectiveWindowMs, effectiveMax, true, now)
        })

        await maybeLazyPrune(decisionNow)
        return result
      } catch (error) {
        const failMode = resolveFailMode()
        reportOperationalError('consume', error, failMode)
        if (failMode === 'open') {
          return buildResult(
            0,
            decisionNow,
            configuredWindowMs,
            configuredMax,
            cost <= configuredMax,
            decisionNow,
          )
        }
        throw error
      }
    },

    async reset(key: string): Promise<void> {
      const fullKey = resolveKey(normalizeKey(key))
      try {
        const pool = resolvePool()
        const runner = resolveReadRunner(pool)
        await runner.query(deleteKeySql, [fullKey])
      } catch (error) {
        const failMode = resolveFailMode()
        reportOperationalError('reset', error, failMode)
        if (failMode === 'open') {
          return
        }
        throw error
      }
    },

    async getRemaining(key: string): Promise<number> {
      const limits = config
      const now = Date.now()
      const fullKey = resolveKey(normalizeKey(key))

      try {
        const pool = resolvePool()
        const runner = resolveReadRunner(pool)
        const queryResult = await runner.query<RateLimitRow>(selectSql, [fullKey])
        const row = queryResult.rows[0]

        if (row) {
          const bucket = parseBucketRow(row)
          if (now - bucket.windowStart < bucket.windowMs) {
            return Math.max(0, bucket.max - bucket.consumed)
          }
        }

        return limits.max
      } catch (error) {
        const failMode = resolveFailMode()
        reportOperationalError('getRemaining', error, failMode)
        if (failMode === 'open') {
          return limits.max
        }
        throw error
      }
    },

    async refund(key: string, cost = 1): Promise<void> {
      if (cost <= 0) {
        return
      }
      if (!Number.isSafeInteger(cost)) {
        throw new RangeError('Refund cost must be a safe integer')
      }

      const fullKey = resolveKey(normalizeKey(key))
      try {
        const pool = resolvePool()
        await runInSerializedTransaction(pool, fullKey, async (runner) => {
          const now = Date.now()
          const queryResult = await runner.query<RateLimitRow>(selectSql, [fullKey])
          const row = queryResult.rows[0]
          if (!row) return

          const bucket = parseBucketRow(row)
          if (now - bucket.windowStart >= bucket.windowMs) {
            return
          }

          const nextConsumed = Math.max(0, bucket.consumed - cost)
          if (nextConsumed !== bucket.consumed) {
            await runner.query(updateConsumedSql, [nextConsumed, fullKey])
          }
        })
      } catch (error) {
        const failMode = resolveFailMode()
        reportOperationalError('refund', error, failMode)
        if (failMode === 'open') {
          return
        }
        throw error
      }
    },

    configure(nextOptions: RateLimitOptions): void {
      const next = { ...config, ...nextOptions }
      assertValidLimits(next.windowMs, next.max)
      config = next
    },

    async pruneExpired(): Promise<number> {
      return pruneExpiredInternal(Date.now())
    },
  }
}

/**
 * Default SQL database-backed rate-limit provider singleton.
 *
 * Lazily resolves the bonded `@molecule/api-database` pool on first operation,
 * uses the `"rateLimits"` table by default, and fails closed unless
 * `DATABASE_RATE_LIMIT_FAIL_MODE=open`.
 */
export const provider: DatabaseRateLimitProvider = createProvider()
