/**
 * Turso database provider: the default pool, DataStore and typed provider, plus
 * factories for explicitly configured instances.
 *
 * @module
 */

import type {
  DatabaseConfig,
  DatabasePool,
  DatabaseProvider,
  DataStore,
} from '@molecule/api-database'

import { createPool } from './pool.js'
import { createStore } from './store.js'
import type { TursoConfig } from './types.js'

/**
 * Creates a Turso-backed `DataStore` (the SQLite dialect over a Turso pool).
 *
 * @param config - Explicit configuration; omitted fields come from `TURSO_*` env vars.
 * @returns A DataStore backed by Turso.
 */
export const createProvider = (config?: TursoConfig): DataStore => createStore(createPool(config))

/**
 * Creates a Turso pool on its own, for callers that want raw SQL access
 * alongside the DataStore.
 *
 * @param config - Explicit configuration; omitted fields come from `TURSO_*` env vars.
 * @returns A DatabasePool backed by Turso.
 */
export const createDatabasePool = (config?: TursoConfig): DatabasePool => createPool(config)

/**
 * The default Turso pool, configured from `TURSO_DATABASE_URL` /
 * `TURSO_AUTH_TOKEN` (and `TURSO_BASE_URL`). Creating it reads nothing and sends
 * nothing — the environment is read on each request — so importing this module
 * is side-effect free and the values may be resolved after import.
 */
export const pool: DatabasePool = createPool()

/**
 * The default DataStore, running the SQLite dialect over the default pool.
 */
export const store: DataStore = createStore(pool)

/**
 * The typed Turso database provider: the default pool, and `createPool` for a
 * pool from the core's generic `DatabaseConfig` — `connectionString` is the
 * database URL, `password` the auth token and `connectionTimeoutMillis` the
 * per-request timeout. The remaining fields (host, port, pool sizes, SSL) have
 * no meaning over Turso's HTTP API and are ignored.
 */
export const provider: DatabaseProvider = {
  pool,
  createPool: (config: DatabaseConfig): DatabasePool =>
    createPool({
      url: config.connectionString,
      authToken: config.password,
      timeoutMs: config.connectionTimeoutMillis,
    }),
}
