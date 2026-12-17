/**
 * `@molecule/api-database-turso` — a `@molecule/api-database` provider for
 * **Turso** (hosted libSQL, a fork of SQLite), reached over Turso's Hrana v2
 * HTTP pipeline API with global `fetch`: no vendor SDK, no native driver, no
 * WebSocket.
 *
 * It runs the same SQLite dialect as `@molecule/api-database-sqlite` and
 * `@molecule/api-database-d1` (`?` placeholders, `TEXT` uuid ids, ISO-8601
 * text dates, booleans as 0/1), and unlike D1 it supports interactive
 * transactions: `withTransaction()` works. Configure it with
 * `TURSO_DATABASE_URL` (the `libsql://…` URL from `turso db show <database> --url`)
 * and `TURSO_AUTH_TOKEN` (from `turso db tokens create <database>`).
 *
 * @example
 * ```typescript
 * import { query, setPool, setStore, withTransaction, create, updateById } from '@molecule/api-database'
 * import { pool, store } from '@molecule/api-database-turso'
 *
 * // TURSO_DATABASE_URL=libsql://my-db-my-org.turso.io
 * // TURSO_AUTH_TOKEN=eyJhbGciOi...
 * setPool(pool)
 * setStore(store)
 *
 * // Raw SQL takes $1-style (or ?) placeholders; the result is { rows, rowCount }.
 * const { rows } = await query<{ id: string }>('SELECT id FROM orders WHERE user_id = $1', ['u1'])
 *
 * // All-or-nothing writes: every call inside joins one interactive transaction.
 * await withTransaction(async () => {
 *   await create('orders', { id: crypto.randomUUID(), user_id: 'u1', total: 25 })
 *   await updateById('products', 'p1', { stock: 9 })
 * })
 * console.log(rows.length)
 * ```
 *
 * @remarks
 * - **Missing configuration fails with the tagged config error**
 *   (`config.notConfigured`, HTTP 503) naming the variable and where to get it.
 *   The URL and token are read from the environment on every request, never at
 *   import time. A loopback URL (`http://127.0.0.1:8080` from `turso dev`) needs
 *   no token. `TURSO_BASE_URL` replaces the HTTP address derived from the
 *   database URL (a proxy, a local server).
 * - **Each `query()` outside a transaction is one HTTP request on a fresh
 *   connection.** A `BEGIN` sent through `pool.query()` is refused, because it
 *   could not span the next statement. Use `withTransaction()` (or
 *   `pool.connect()` for a manual `BEGIN` … `COMMIT`).
 * - **Transactions are short-lived by design.** `withTransaction()` holds one
 *   server stream (`BEGIN IMMEDIATE`, so it takes the write lock up front). Turso
 *   closes a stream after a few idle seconds and limits how long a transaction
 *   may stay open; when that happens the transaction is rolled back and the next
 *   statement fails naming why. Never await user input, an HTTP call to another
 *   service, or a timer inside `withTransaction()`.
 * - **Errors keep the SQLite codes callers test for.** Turso reports only
 *   `SQLITE_CONSTRAINT`; the bond maps the message to the extended code
 *   (`SQLITE_CONSTRAINT_UNIQUE`, `SQLITE_CONSTRAINT_NOTNULL`,
 *   `SQLITE_CONSTRAINT_FOREIGNKEY`, …) on `error.code`, exactly as the sqlite
 *   bond's errors carry it, and the message names the failing statement (never
 *   the bound values).
 * - **Values round-trip like the sqlite bond.** A column declared `BOOLEAN`
 *   reads back as `true`/`false`, `JSON`/`JSONB` as the parsed value, blobs as
 *   `Buffer`. Integers beyond 2^53 read back as their exact decimal string
 *   (the way the PostgreSQL driver returns `bigint`), never a rounded number.
 * - **Foreign keys are enforced.** Every stream opens with
 *   `PRAGMA foreign_keys = ON` in the same request as its first statement
 *   (opt out with `createPool({ foreignKeys: false })`).
 * - **Migrations do not run through this bond.** Apply schema SQL with the Turso
 *   CLI (`turso db shell <database> < migrations/001_init.sql`) or from a deploy
 *   step that runs the files through `query()`. Write SQLite DDL: `id TEXT
 *   PRIMARY KEY` for uuid ids, never `SERIAL`, `UUID DEFAULT gen_random_uuid()`
 *   or `now()`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './capabilities.js'
export * from './client.js'
export * from './errors.js'
export * from './pool.js'
export * from './provider.js'
export * from './secrets.js'
export * from './store.js'
export * from './types.js'
export * from './values.js'
