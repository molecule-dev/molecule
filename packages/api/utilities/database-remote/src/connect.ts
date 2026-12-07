/**
 * {@link connectRemote} entry point — dispatches to the per-engine client
 * implementation and (in production) lazy-imports the underlying driver.
 *
 * @module
 */

import type { MysqlPoolFactory, PgPoolFactory, SqliteDbFactory } from './driverTypes.js'
import { createMysqlRemoteDb, defaultMysqlPoolFactory, parseMysqlDatabase } from './mysql-client.js'
import { createPgRemoteDb, DEFAULT_POOL_SIZE, defaultPgPoolFactory } from './pg-client.js'
import { createSqliteRemoteDb, defaultSqliteFactory } from './sqlite-client.js'
import { type Resolve, serverTarget, sqliteFileWithin } from './target.js'
import { type RemoteDb, type RemoteDbConnection, RemoteDbError } from './types.js'

/**
 * Per-driver factory hooks — pass these to {@link connectRemote} to swap
 * the real `pg` / `mysql2` / `better-sqlite3` driver for a hand-rolled
 * mock during testing.
 */
export interface ConnectRemoteHooks {
  /** Factory for `pg.Pool`. Defaults to `(cfg) => new pg.Pool(cfg)`. */
  pgPoolFactory?: PgPoolFactory
  /** Factory for `mysql2/promise.createPool`. Defaults to the real one. */
  mysqlPoolFactory?: MysqlPoolFactory
  /** Factory for `better-sqlite3`. Defaults to `new BetterSqlite3(...)`. */
  sqliteFactory?: SqliteDbFactory
  /** How a server's host name is resolved. Defaults to the system resolver. */
  resolve?: Resolve
}

/**
 * What this process may do for a registered database. Set by the app, never
 * read from the connection a person registered.
 */
export interface ConnectRemoteOptions {
  /**
   * Let a server be at a private, loopback or link-local address. Off by
   * default: a server is connected only when its host resolves to public
   * addresses. Turn it on for a tool whose users may browse databases inside
   * your own network, and only when every user is trusted: any of them could
   * then reach every database this process can.
   */
  allowPrivateNetworks?: boolean
  /**
   * The directories a SQLite file may live in. A file outside every one of
   * them is refused, and so is every file until a directory is named.
   */
  sqliteRoots?: readonly string[]
}

/**
 * Connect to a user-supplied remote database for inspection and query
 * execution. Distinct from the app's own DataStore — this is a separate
 * driver pool, keyed by `connection.url`, intended for the `database-admin`
 * flagship app and similar features where end-users register databases
 * to browse.
 *
 * A connection URL is read as a server address and nothing else (see
 * {@link serverTarget}): the host is judged, the dial is pinned to the checked
 * address, and any other setting in the URL is refused.
 *
 * Drivers are loaded lazily — only the engine the caller actually uses
 * will be `import()`ed, so missing optional peer deps (`pg`, `mysql2`,
 * `better-sqlite3`) only trip a `driver-not-installed` error when that
 * engine is selected.
 *
 * @param connection - Engine type, URL / path, optional read-only flag,
 *   optional pool size.
 * @param hooks - Optional driver-factory overrides for testing.
 * @param options - Whether private networks may be reached, and where SQLite
 *   files may live.
 * @returns A connected {@link RemoteDb}.
 * @throws {RemoteDbError} `code === 'invalid-config'` for an empty `url`, for
 *   anything in a server URL that is not a server address, and for a SQLite
 *   file outside `sqliteRoots`.
 * @throws {RemoteDbError} `code === 'unsupported-type'` for unknown `type`.
 * @throws {RemoteDbError} `code === 'driver-not-installed'` if the matching
 *   peer driver is not installed in the host project.
 * @throws {RemoteDbError} `code === 'refused-target'` for a private, loopback
 *   or link-local address.
 * @throws {RemoteDbError} `code === 'connection-failed'` for a name that does
 *   not resolve, and for transport / handshake failures.
 *
 * @example
 * ```ts
 * import { connectRemote } from '@molecule/api-database-remote'
 *
 * const db = await connectRemote({
 *   url: `postgresql://reader:${process.env.ANALYTICS_DB_PASSWORD}@db.example.com:5432/analytics`,
 *   type: 'postgresql',
 *   readonly: true,
 * })
 *
 * try {
 *   const tables = await db.listTables('public')
 *   const result = await db.runQuery(
 *     'SELECT * FROM users WHERE created_at > $1 LIMIT 100',
 *     [new Date('2024-01-01')],
 *     { timeoutMs: 5_000, maxRows: 50 },
 *   )
 *   console.log(result.columns.map((c) => c.name), result.rows.length)
 * } finally {
 *   await db.disconnect()
 * }
 * ```
 */
export async function connectRemote(
  connection: RemoteDbConnection,
  hooks: ConnectRemoteHooks = {},
  options: ConnectRemoteOptions = {},
): Promise<RemoteDb> {
  if (!connection.url || typeof connection.url !== 'string') {
    throw new RemoteDbError('invalid-config', 'connection.url is required')
  }
  const readonly = connection.readonly === true
  const poolSize = connection.poolSize ?? DEFAULT_POOL_SIZE

  switch (connection.type) {
    case 'postgresql': {
      // Judged before the driver is loaded, so a refused target dials nothing.
      const target = await serverTarget(connection.url, 'postgresql', {
        allowPrivateNetworks: options.allowPrivateNetworks,
        resolve: hooks.resolve,
      })
      const factory = hooks.pgPoolFactory ?? (await defaultPgPoolFactory())
      let pool
      try {
        pool = factory({
          connectionString: target.connectionString,
          max: poolSize,
          ...(target.ssl ? { ssl: target.ssl } : {}),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new RemoteDbError('connection-failed', `Postgres connect failed: ${message}`, {
          cause: error,
        })
      }
      try {
        // Eagerly probe the pool so connection failures surface here, not
        // on the first user query.
        const probe = await pool.connect()
        try {
          probe.release()
        } catch (_error) {
          // release() may throw if the connection was already closed; the
          // probe succeeded so this is safe to ignore.
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        try {
          await pool.end()
        } catch (_error) {
          // Best-effort cleanup before re-throwing the real error; if end()
          // also fails there is nothing actionable to do here.
        }
        throw new RemoteDbError('connection-failed', `Postgres connect failed: ${message}`, {
          cause: error,
        })
      }
      return createPgRemoteDb(pool, readonly)
    }

    case 'mysql': {
      const target = await serverTarget(connection.url, 'mysql', {
        allowPrivateNetworks: options.allowPrivateNetworks,
        resolve: hooks.resolve,
      })
      const factory = hooks.mysqlPoolFactory ?? (await defaultMysqlPoolFactory())
      let pool
      try {
        pool = factory({
          uri: target.connectionString,
          connectionLimit: poolSize,
          multipleStatements: false,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new RemoteDbError('connection-failed', `MySQL connect failed: ${message}`, {
          cause: error,
        })
      }
      try {
        // Probe with a trivial query so handshake errors surface up front.
        await pool.query('SELECT 1', [])
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        try {
          await pool.end()
        } catch (_error) {
          // Best-effort cleanup before re-throwing the real error; if end()
          // also fails there is nothing actionable to do here.
        }
        throw new RemoteDbError('connection-failed', `MySQL connect failed: ${message}`, {
          cause: error,
        })
      }
      const defaultDb = parseMysqlDatabase(target.connectionString)
      return createMysqlRemoteDb(pool, defaultDb, readonly)
    }

    case 'sqlite': {
      const file = sqliteFileWithin(connection.url, options.sqliteRoots ?? [])
      const factory = hooks.sqliteFactory ?? (await defaultSqliteFactory())
      try {
        const db = factory(file, { readonly })
        return createSqliteRemoteDb(db, readonly)
      } catch (error) {
        if (error instanceof RemoteDbError) throw error
        const message = error instanceof Error ? error.message : String(error)
        throw new RemoteDbError('connection-failed', `SQLite open failed: ${message}`, {
          cause: error,
        })
      }
    }

    default: {
      throw new RemoteDbError(
        'unsupported-type',
        `Unsupported remote database type: ${String(connection.type)}`,
      )
    }
  }
}
