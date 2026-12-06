/**
 * MySQL database provider for molecule.dev.
 *
 * @see https://www.npmjs.com/package/mysql2
 *
 * @remarks
 * - **Connection config is required, one way or another.** Set `MYSQL_URL`, OR the
 *   discrete `MYSQL_HOST`/`MYSQL_PORT`/`MYSQL_DATABASE`/`MYSQL_USER`/`MYSQL_PASSWORD`
 *   vars, OR pass an explicit config object to `createPool()`. With NONE of those,
 *   `createPool()` now throws an actionable "MYSQL_URL is not set" error at first use
 *   instead of silently connecting as `root@localhost` with no password and failing
 *   later with a raw `ECONNREFUSED`/`ER_ACCESS_DENIED`.
 * - **`pool.stats` is `undefined`** — mysql2 exposes no public stats API. Call it as
 *   `pool.stats?.()` (the `DatabasePool` interface already marks it optional); a
 *   fabricated `{ total: 0, idle: 0, waiting: 0 }` would read as "pool down" to a
 *   health page even on a perfectly healthy connection. Only the postgresql bond
 *   returns real counts.
 * - **`like` is case-insensitive and does NOT escape the value** — the caller's own
 *   `%`/`_` are honored as wildcards, identical to the postgresql/sqlite bonds. For
 *   human-typed search input, use `ilike` instead (escapes + auto-wraps `%…%`) — see
 *   `WhereCondition['operator']` in `@molecule/api-database`.
 * - **Each migration file runs ONCE**: the `_molecule_migrations` table records it, so an
 *   edit to an applied file never runs — change an applied schema in a NEW file.
 * - **A migration file with a genuine error** (not an idempotent "already exists")
 *   now FAILS the boot with every broken file named, instead of warn-logging and
 *   booting with a partial schema.
 * - **A UNIQUE index with a `WHERE` clause is refused.** MySQL has no partial
 *   indexes, so applying it as a full UNIQUE index would forbid rows PostgreSQL
 *   allows (a user's second non-default payment method). The migrator throws
 *   `UnsupportedSqlFeatureError`, naming the file and construct, before any of
 *   that file's statements run — see {@link sqlCapabilities}.
 *
 * @example
 * ```typescript
 * import { setMigrator, setPool, setStore } from '@molecule/api-database'
 * import { migrator, pool, store } from '@molecule/api-database-mysql'
 *
 * setPool(pool) // reads MYSQL_URL (or MYSQL_HOST/…) lazily on first use
 * setStore(store)
 * setMigrator(migrator)
 * ```
 *
 * @module
 */

import type { DatabaseMigratorFactory } from '@molecule/api-database'

import { createMigrator } from './migrator.js'

export * from './browser-guard.js'
export * from './capabilities.js'
export * from './lifecycle.js'
export * from './migrator.js'
export * from './provider.js'
export * from './secrets.js'
export * from './store.js'
export * from './types.js'

/**
 * Bondable MySQL migrator factory (`setMigrator(migrator)`).
 */
export const migrator: DatabaseMigratorFactory = createMigrator
