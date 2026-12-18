/**
 * Type definitions for `@molecule/api-rate-limit-database`.
 *
 * @module
 */

import type { DatabasePool } from '@molecule/api-database'
import type { RateLimitOptions, RateLimitProvider } from '@molecule/api-rate-limit'

export type {
  RateLimitConsumeOptions,
  RateLimitOptions,
  RateLimitProvider,
  RateLimitResult,
} from '@molecule/api-rate-limit'

/**
 * How the database rate limiter behaves when a database operation fails.
 *
 * - `'closed'` (default) — Report telemetry via `trackBondFailure`, log at `error`
 *   severity, and rethrow the underlying database error so callers fail closed.
 * - `'open'` — Report telemetry via `trackBondFailure`, log at `error` severity,
 *   and return a fail-open result so transient database blips do not block traffic.
 */
export type DatabaseRateLimitFailMode = 'open' | 'closed'

/**
 * A persisted rate-limit bucket row stored in the database table.
 */
export interface DatabaseBucket {
  /** Number of tokens consumed in the current window. */
  consumed: number

  /** Timestamp (ms since epoch) when the current window started. */
  windowStart: number

  /** Window duration (ms) this bucket was created with. */
  windowMs: number

  /** Maximum requests allowed within this bucket's window. */
  max: number

  /** Expiration timestamp (ms since epoch), equal to `windowStart + windowMs`. */
  expiresAt: number
}

/**
 * Configuration options for {@link createProvider}.
 */
export interface DatabaseRateLimitOptions extends Partial<RateLimitOptions> {
  /**
   * Explicit `@molecule/api-database` connection pool. When omitted, resolves the
   * currently bonded pool lazily via `getPool()` on each operation.
   */
  pool?: DatabasePool

  /**
   * SQL table name used to persist rate-limit buckets.
   * Must match `/^[a-zA-Z_][a-zA-Z0-9_]*$/`.
   *
   * @defaultValue `'rateLimits'`
   */
  tableName?: string

  /**
   * What to do when a database operation fails:
   *
   * - `'closed'` (default) — Report telemetry via `trackBondFailure`, log at `error`
   *   severity, and rethrow the error.
   * - `'open'` — Report telemetry via `trackBondFailure`, log at `error` severity,
   *   and admit the request (or return full budget / no-op for reads and resets).
   *
   * Defaults from `process.env.DATABASE_RATE_LIMIT_FAIL_MODE === 'open'` when unset,
   * otherwise `'closed'`.
   */
  failMode?: DatabaseRateLimitFailMode

  /**
   * Minimum interval in milliseconds between automatic expired-row prune passes
   * triggered lazily after `consume()` calls. Set to `0` to disable automatic
   * pruning (explicit `pruneExpired()` remains available).
   *
   * @defaultValue `60000`
   */
  pruneIntervalMs?: number

  /**
   * When `true` (default), IPv6 addresses in IP-keyed buckets are normalized to
   * their `/64` subnet prefix and IPv4-mapped IPv6 addresses (`::ffff:x.y.z.w`)
   * collapse to IPv4 so rotating IPv6 interface identifiers cannot bypass IP
   * ceilings.
   *
   * @defaultValue `true`
   */
  normalizeIpv6Prefix?: boolean
}

/**
 * Database-backed rate-limit provider interface extending {@link RateLimitProvider}
 * with explicit expired-row pruning.
 */
export interface DatabaseRateLimitProvider extends RateLimitProvider {
  /**
   * Deletes expired rate-limit bucket rows (`"expiresAt" <= now`) from the
   * backing table and returns the number of removed rows.
   *
   * Non-fatal on database errors: emits `trackBondFailure`, logs a warning, and
   * returns `0`.
   *
   * @returns Number of expired rows deleted.
   */
  pruneExpired(): Promise<number>
}
