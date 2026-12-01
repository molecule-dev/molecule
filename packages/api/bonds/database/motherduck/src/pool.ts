/**
 * MotherDuck `DatabasePool` implementation — hosted DuckDB reached through
 * the same `@duckdb/node-api` client with an `md:` connection string.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when pool.js is imported directly
// (not through the package barrel).
import './secrets.js'
import { DuckDBInstance } from '@duckdb/node-api'

import type { DatabasePool } from '@molecule/api-database'
// Subpath imports (not the barrel) so importing this bond does NOT fire the
// duckdb bond's own lifecycle registration on its default pool — the same
// rule the d1 bond follows for @molecule/api-database-sqlite.
import { createDuckdbConnectionPool } from '@molecule/api-database-duckdb/pool.js'
import { ConnectionLock } from '@molecule/api-database-duckdb/queue.js'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type { MotherduckConfig } from './types.js'

/** The connection string when nothing is configured. */
const DEFAULT_CONNECTION_STRING = 'md:'

/** The env var this bond reads the token from by default. */
export const DEFAULT_TOKEN_ENV = 'MOTHERDUCK_TOKEN'

/**
 * Resolve the `md:` connection string: config, then `MOTHERDUCK_DATABASE`,
 * then `md:`.
 *
 * @param config - Pool configuration.
 * @returns The connection string.
 */
export function chooseConnectionString(config?: MotherduckConfig): string {
  if (config?.connectionString) return config.connectionString
  return process.env.MOTHERDUCK_DATABASE ?? DEFAULT_CONNECTION_STRING
}

/**
 * Resolve the token from config or the env var, lazily — never at import time.
 * `undefined` when the caller must fall back to the client's own auto-read of
 * a lowercase `motherduck_token` env var.
 *
 * @param config - Pool configuration.
 * @returns The token, or `undefined` when nothing is set.
 */
export function resolveToken(config?: MotherduckConfig): string | undefined {
  if (config?.token) return config.token
  const env = config?.tokenEnv ?? DEFAULT_TOKEN_ENV
  return process.env[env] ?? undefined
}

/**
 * Creates a `DatabasePool` backed by MotherDuck.
 *
 * The connection opens on first use, not here, so creating a pool is free and
 * synchronous. The instance is opened through `DuckDBInstance.fromCache` —
 * mandatory per MotherDuck's docs: the Node client does NOT cache instances
 * by default, and every bare `create('md:…')` re-fetches the catalog.
 *
 * @param config - Connection string, token and wait timeout.
 * @returns A pool over one long-lived MotherDuck connection.
 */
export const createPool = (config?: MotherduckConfig): DatabasePool =>
  createDuckdbConnectionPool(
    'MotherDuck',
    async () => {
      const connectionString = chooseConnectionString(config)
      const token = resolveToken(config)
      if (!token && process.env.motherduck_token == null) {
        throw configNotConfiguredError('MOTHERDUCK_TOKEN', 'the MotherDuck database')
      }
      const options = { ...(token ? { motherduck_token: token } : {}), ...config?.config }
      const instance = await DuckDBInstance.fromCache(connectionString, options)
      // fromCache owns this instance. Closing our connection leaves other pools
      // and future users of the cached instance intact.
      return { instance, lock: new ConnectionLock() }
    },
    config?.acquireTimeoutMillis,
  )
