/**
 * MySQL database provider implementation.
 *
 * @module
 */

import type {
  Pool,
  PoolConnection,
  PoolOptions,
  ResultSetHeader,
  RowDataPacket,
} from 'mysql2/promise'
import mysql from 'mysql2/promise'

import { getLogger } from '@molecule/api-bond'
const logger = getLogger()
// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type {
  DatabaseConfig,
  DatabaseConnection,
  DatabasePool,
  DatabaseTransaction,
  QueryResult,
} from '@molecule/api-database'
import { getActiveTransaction } from '@molecule/api-database'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { onFailure, reportFailure } from './failures.js'
import { registerLifecycleIntegration } from './lifecycle.js'
import type { MysqlSyntax } from './sql-dialect.js'
import { coerceMysqlParam, convertPlaceholders, normalizeMysqlRows } from './utilities.js'

/** Send bound values separately so MySQL recognizes the parameter markers itself. */
async function query<T>(
  driver: PoolConnection,
  sql: string,
  values?: unknown[],
  standalone = false,
): Promise<QueryResult<T>> {
  let syntax: MysqlSyntax | undefined
  if ((sql.includes('\\') || /\/\*M?!/.test(sql)) && /[?$]/.test(sql)) {
    // The same SQL text can have different marker offsets on different sessions.
    const [[settings]] = await driver
      .query<RowDataPacket[]>('SELECT @@SESSION.sql_mode AS mode, VERSION() AS version')
      .catch(onFailure('configure'))
    const modes = String(settings.mode).split(',')
    const version = String(settings.version)
    const [major, minor, patch] = version.split(/[.-]/, 3).map(Number)
    syntax = {
      backslashEscapes: !modes.includes('NO_BACKSLASH_ESCAPES'),
      ansiQuotes: modes.includes('ANSI_QUOTES'),
      version: major * 10000 + minor * 100 + patch,
      maria: version.includes('MariaDB'),
    }
  }
  const { text, values: params } = convertPlaceholders(sql, values, mysql.escapeId, syntax)
  const [rows, fields] = await (
    params.length
      ? driver.execute<RowDataPacket[] | ResultSetHeader>(text, params.map(coerceMysqlParam))
      : driver.query<RowDataPacket[] | ResultSetHeader>(text, [])
  ).catch(onFailure('query'))
  // The MySQL OK packet's IN_TRANS and AUTOCOMMIT flags describe the actual
  // server state after BEGIN, SET autocommit, and other session commands.
  if (
    standalone &&
    !Array.isArray(rows) &&
    rows.serverStatus !== undefined &&
    ((rows.serverStatus & 1) !== 0 || (rows.serverStatus & 2) === 0)
  ) {
    throw new Error('Use pool.connect() or withTransaction() for a MySQL transaction')
  }
  return {
    rows: Array.isArray(rows) ? normalizeMysqlRows<T>(rows, fields) : [],
    rowCount: Array.isArray(rows) ? rows.length : rows.affectedRows,
    fields: fields?.map((field) => ({ name: field.name, dataTypeID: field.type })),
  }
}

/** Serialize mode lookup, execution and release on a dedicated checkout. */
function lease(driver: PoolConnection): {
  query: DatabaseConnection['query']
  settled: () => Promise<void>
} {
  let tail = Promise.resolve()
  return {
    query<T>(text: string, values?: unknown[]) {
      const result = tail.then(() => query<T>(driver, text, values))
      tail = result.then(
        () => {},
        (_error: unknown) => {
          // The rejected query belongs to its caller; cleanup still has to run.
        },
      )
      return result
    },
    settled: () => tail,
  }
}

/** Adapt the mysql2 pool. Only the handle that owns a checkout may use or return it. */
const createMySQLPool = (mysqlPool: Pool): DatabasePool => {
  const ownTransactions = new WeakSet<DatabaseTransaction>()
  const ensureIndependentCheckout = (): void => {
    const active = getActiveTransaction()
    if (active && ownTransactions.has(active)) {
      throw new Error(
        'MySQL: use pool.query() inside withTransaction(); nested checkouts would leave the transaction',
      )
    }
  }
  const checkout = (): Promise<PoolConnection> =>
    mysqlPool.getConnection().catch(onFailure('connect'))
  return {
    async query<T>(text: string, values?: unknown[]) {
      const active = getActiveTransaction()
      if (active && ownTransactions.has(active)) return active.query<T>(text, values)
      const driver = await checkout()
      try {
        const result = await query<T>(driver, text, values, true)
        driver.release()
        return result
      } catch (error) {
        driver.destroy()
        throw error
      }
    },
    async connect(): Promise<DatabaseConnection> {
      ensureIndependentCheckout()
      const connection = await checkout()
      const leased = lease(connection)
      let released = false
      let used = false
      return {
        async query<T>(text: string, values?: unknown[]) {
          if (released) throw new Error('MySQL: query on a released connection')
          used = true
          return leased.query<T>(text, values)
        },
        release() {
          if (released) return
          released = true
          // A raw BEGIN or SET autocommit=0 must not survive the checkout.
          if (!used) connection.release()
          else
            void leased
              .settled()
              .then(() => connection.reset())
              .then(
                () => connection.release(),
                (error: unknown) => {
                  reportFailure('reset', error)
                  connection.destroy()
                },
              )
        },
      }
    },
    async transaction() {
      ensureIndependentCheckout()
      const connection = await checkout()
      try {
        await connection.beginTransaction()
      } catch (error) {
        connection.destroy()
        reportFailure('begin', error)
        throw error
      }
      let outcome: 'commit' | 'rollback' | undefined
      const leased = lease(connection)
      let completion: Promise<void> = Promise.resolve()
      const send = async (operation: 'commit' | 'rollback'): Promise<void> => {
        try {
          await leased.settled()
          await connection[operation]()
        } catch (error) {
          connection.destroy()
          reportFailure(operation, error)
          throw error
        }
        connection.release()
      }
      const finish = (operation: 'commit' | 'rollback'): Promise<void> => {
        if (outcome === operation) return completion
        if (outcome && operation === 'commit')
          return Promise.reject(new Error('MySQL: transaction was rolled back'))
        if (outcome)
          return completion.catch((_error) => {
            // A cleanup rollback after commit waits for the already-reported commit outcome.
          })
        outcome = operation
        completion = send(operation)
        return completion
      }
      const tx: DatabaseTransaction = {
        async query<T>(text: string, values?: unknown[]) {
          if (outcome) throw new Error('MySQL: query on a finished transaction')
          return leased.query<T>(text, values)
        },
        release() {
          if (outcome) return
          outcome = 'rollback'
          connection.destroy()
        },
        commit: () => finish('commit'),
        rollback: () => finish('rollback'),
      }
      ownTransactions.add(tx)
      return tx
    },
    async end() {
      ensureIndependentCheckout()
      await mysqlPool.end().catch(onFailure('end'))
    },
    // mysql2 has no public pool statistics.
  }
}

/**
 * Creates a MySQL database pool that implements the `DatabasePool` interface.
 * Reads `MYSQL_URL`, `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_DATABASE`, `MYSQL_USER`,
 * and `MYSQL_PASSWORD` from env if not provided in config.
 *
 * @param config - Database connection configuration.
 * @returns A `DatabasePool` backed by a MySQL connection pool.
 */
export const createPool = (config?: DatabaseConfig): DatabasePool => {
  const connectionString = config?.connectionString ?? process.env.MYSQL_URL
  const database = config?.database ?? process.env.MYSQL_DATABASE

  // Fail fast with an actionable message instead of silently defaulting to
  // host=localhost/user=root/no-password: without this, an unconfigured app's
  // first query failed with a raw driver ECONNREFUSED/ER_ACCESS_DENIED instead
  // of naming the missing env var. Only fires when NOTHING identifies a target
  // database — no connection string/MYSQL_URL, no database name/MYSQL_DATABASE,
  // AND no explicit config object at all. An explicit config (even partial,
  // e.g. a discrete-var setup passing just `host`+`user`) is the caller's
  // deliberate choice and is never second-guessed here.
  const hasExplicitConfig = config != null && Object.keys(config).length > 0
  if (!connectionString && !database && !hasExplicitConfig) {
    throw configNotConfiguredError('MYSQL_URL', 'the MySQL database connection')
  }

  const poolConfig: PoolOptions = connectionString
    ? { uri: connectionString }
    : {
        host: config?.host ?? process.env.MYSQL_HOST ?? 'localhost',
        port: config?.port ?? parseInt(process.env.MYSQL_PORT ?? '3306', 10),
        database,
        user: config?.user ?? process.env.MYSQL_USER ?? 'root',
        password: config?.password ?? process.env.MYSQL_PASSWORD,
        waitForConnections: true,
        connectionLimit: config?.max ?? 10,
        queueLimit: 0,
        connectTimeout: config?.connectionTimeoutMillis ?? 10000,
      }

  if (config?.ssl) {
    if (typeof config.ssl === 'boolean') {
      poolConfig.ssl = {}
    } else {
      poolConfig.ssl = {
        rejectUnauthorized: config.ssl.rejectUnauthorized,
        ca: config.ssl.ca,
        key: config.ssl.key,
        cert: config.ssl.cert,
      }
    }
  }

  const mysqlPool = mysql.createPool(poolConfig)

  logger.debug('MySQL pool created')

  return createMySQLPool(mysqlPool)
}

/**
 * Lazily-initialized default pool. Created on first property access so that
 * the `MYSQL_URL` / `MYSQL_*` env vars have been populated by the secrets
 * layer's `resolveAll()` first — the same pattern as the postgresql and
 * sqlite bonds. The previous EAGER `createPool()` at module load froze the
 * connection config at import time, so a `MYSQL_URL` resolved later was
 * silently ignored and the app connected to `localhost:3306` as `root`.
 */
let _pool: DatabasePool | null = null

/**
 * Returns the lazily-initialized default pool, creating it from env-based
 * configuration on first access.
 * @returns The singleton `DatabasePool` instance.
 */
function getPoolInstance(): DatabasePool {
  if (!_pool) {
    _pool = createPool()
  }
  return _pool
}

/**
 * The default MySQL pool instance, created with env-based configuration on
 * first use.
 */
export const pool: DatabasePool = new Proxy({} as DatabasePool, {
  get(_, prop, receiver) {
    return Reflect.get(getPoolInstance(), prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    return Reflect.set(getPoolInstance(), prop, value)
  },
})

/**
 * Whether the lazy default pool has been created.
 *
 * Readiness and shutdown wiring must not FORCE a connection.
 *
 * @returns `true` once the default pool exists.
 */
export const defaultPoolCreated = (): boolean => _pool !== null

/**
 * Close the lazy default pool, if it was created.
 *
 * @returns Resolves once the pool has ended.
 */
export const closeDefaultPool = async (): Promise<void> => {
  const current = _pool
  _pool = null
  if (current) await current.end()
}

// Register the readiness probe and shutdown hook once, when this bond is
// imported; the core queues them until a lifecycle provider is bonded.
registerLifecycleIntegration({
  ping: async () => {
    await pool.query('SELECT 1')
  },
  close: closeDefaultPool,
  created: defaultPoolCreated,
})
