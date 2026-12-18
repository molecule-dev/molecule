/**
 * Database-backed rate-limit provider for molecule.dev.
 *
 * Implements `@molecule/api-rate-limit` on top of any bonded `@molecule/api-database`
 * pool (PostgreSQL, PGLite, SQLite, MySQL, etc.). Persists per-bucket `windowMs` and
 * `max` metadata in SQL so per-route limits and refunds work accurately across
 * restarts and multi-instance deployments without requiring Redis.
 *
 * @example
 * ```typescript
 * import { setProvider, consume } from '@molecule/api-rate-limit'
 * import { createProvider, provider } from '@molecule/api-rate-limit-database'
 *
 * // Bond the default singleton (uses the bonded @molecule/api-database pool):
 * setProvider(provider)
 * provider.configure({ windowMs: 60_000, max: 100 })
 *
 * const result = await consume('login:ip:203.0.113.10', 1, { windowMs: 900_000, max: 5 })
 * if (!result.allowed) console.log('Retry after', result.retryAfter)
 *
 * // Or customize table name, fail mode, and pruning interval:
 * const custom = createProvider({
 *   tableName: 'apiRateLimits',
 *   failMode: 'open',
 *   pruneIntervalMs: 300_000,
 * })
 * setProvider(custom)
 * await custom.pruneExpired()
 * ```
 *
 * @remarks
 * - **Wire the database bond and apply `setup/rateLimits.sql` first.** The table is
 *   not auto-created at runtime; include `setup/rateLimits.sql` (or the DDL from
 *   {@link getRateLimitsMigrationSql}) in your database migrations.
 * - **Multi-instance atomicity.** `consume()` and `refund()` run inside a database
 *   transaction and best-effort acquire a PostgreSQL `pg_advisory_xact_lock` inside a
 *   `SAVEPOINT` (non-PostgreSQL pools roll back to the savepoint cleanly and fall back
 *   to per-key in-process serialization). Calls made inside an enclosing
 *   `withTransaction()` join that transaction without taking the in-process mutex to
 *   avoid AB-BA deadlocks.
 * - **Failure telemetry & `failMode`.** Operational database errors always emit
 *   `trackBondFailure({ bond: 'rate-limit-database', operation, error })` and log at
 *   `error` severity. By default (`failMode: 'closed'`), errors are rethrown; set
 *   `failMode: 'open'` or `DATABASE_RATE_LIMIT_FAIL_MODE=open` to admit requests during
 *   a database outage.
 * - **IPv6 `/64` normalization.** Enabled by default (`normalizeIpv6Prefix: true`),
 *   matching `@molecule/api-rate-limit-memory` so rotating IPv6 interface identifiers
 *   share one subnet bucket.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
