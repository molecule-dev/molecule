/**
 * DuckDB `DatabasePool` implementation using `@duckdb/node-api`.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when pool.js is imported directly
// (not through the package barrel).
import './secrets.js'
import type { DuckDBConnection, DuckDBInstance, DuckDBValue } from '@duckdb/node-api'
import { ResultReturnType } from '@duckdb/node-api'

import { trackBondFailure } from '@molecule/api-analytics'
import type {
  DatabaseConnection,
  DatabasePool,
  DatabaseTransaction,
  QueryResult,
} from '@molecule/api-database'
import { getActiveTransaction } from '@molecule/api-database'

import { acquireInstance, releaseInstance } from './instances.js'
import type { ConnectionLock } from './queue.js'
import type { DuckdbConfig } from './types.js'
import { coerceDuckdbParam, normalizeDuckdbRows } from './utilities.js'

/** Default wait for the single connection. */
const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000

/** How much of a failing statement the error message carries (whitespace-collapsed). */
const STATEMENT_IN_MESSAGE_CAP = 200

/**
 * Runs `statement` and, when the client throws, names the statement that failed.
 *
 * DuckDB's errors carry no SQL at all (`Catalog Error: Table with name x does
 * not exist!`, `Binder Error: …`) — the same blind spot the sqlite bond patches
 * with `withStatementContext`. The error keeps its class and message; its
 * message gains the statement on one line, and `sql` carries the statement
 * whole. The bound VALUES are never part of either.
 *
 * @param sql - The statement as the driver received it.
 * @param run - Runs the statement and returns its result.
 * @returns Whatever `run` returned.
 */
async function withStatementContext<R>(sql: string, run: () => Promise<R>): Promise<R> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof Error && !('sql' in error)) {
      const oneLine = sql.replace(/\s+/g, ' ').trim().slice(0, STATEMENT_IN_MESSAGE_CAP)
      if (Reflect.set(error, 'sql', sql)) {
        Reflect.set(error, 'message', `${error.message} — in: ${oneLine}`)
      }
    }
    throw error
  }
}

/**
 * Runs one statement on a connection and normalizes its result into the core
 * `QueryResult` shape. `$1`-style and `?` placeholders pass through to
 * DuckDB untranslated — both are native. With VALUES the client prepares the
 * statement (one statement only); without values a multi-statement string
 * runs in full and the LAST statement's result is returned (the pglite bond's
 * simple-query behavior).
 *
 * `rowCount` follows node-postgres: rows returned for a statement that
 * produced rows (a SELECT, or `INSERT/UPDATE/DELETE … RETURNING` — DuckDB
 * reports 0 changed rows for a RETURNING statement, so the returned rows ARE
 * the affected count), `rowsChanged` for plain DML, `null` for DDL.
 *
 * @param connection - The connection to run on.
 * @param text - SQL with `$1, $2, …` or `?` placeholders.
 * @param values - Positional parameter values (already coerced).
 * @returns The normalized result.
 */
export async function runDuckdbQuery<T = Record<string, unknown>>(
  connection: DuckDBConnection,
  text: string,
  values?: DuckDBValue[],
): Promise<QueryResult<T>> {
  return withStatementContext(text, async (): Promise<QueryResult<T>> => {
    // run(text, values) executes preceding statements before binding the last
    // one. Native prepare rejects a multi-statement input before any write.
    const prepared = values?.length ? await connection.prepare(text) : undefined
    try {
      if (prepared && values) prepared.bind(values)
      const result = prepared ? await prepared.run() : await connection.run(text)
      try {
        if (result.returnType !== ResultReturnType.QUERY_RESULT) {
          return { rows: [] as T[], rowCount: result.rowsChanged }
        }
        const rows = normalizeDuckdbRows<T>(await result.getRowObjectsJS())
        return { rows, rowCount: rows.length }
      } finally {
        result.closeSync()
      }
    } finally {
      prepared?.destroySync()
    }
  })
}

/** An instance with its database-wide lock and optional ownership cleanup. */
interface PoolInstance {
  instance: DuckDBInstance
  lock: ConnectionLock
  close?: () => void
}

/**
 * Shares the native binding, transaction and connection lifecycle between
 * embedded DuckDB and MotherDuck. An uncertain transaction outcome retires
 * the connection while retaining the instance (including in-memory data).
 *
 * @param name - Driver name for errors and telemetry.
 * @param open - Lazily acquires the owned or cached instance for this pool.
 * @param timeout - Maximum wait for exclusive use of the connection.
 * @returns The serialized pool.
 */
export function createDuckdbConnectionPool(
  name: 'DuckDB' | 'MotherDuck',
  open: () => Promise<PoolInstance>,
  timeout = DEFAULT_ACQUIRE_TIMEOUT_MS,
): DatabasePool {
  const bond = name === 'DuckDB' ? 'database-duckdb' : 'database-motherduck'
  const ownTransactions = new WeakSet<DatabaseTransaction>()
  let opening: Promise<PoolInstance> | undefined
  let current: PoolInstance | undefined
  let connection: DuckDBConnection | undefined
  let ended = false
  let closing: Promise<void> | undefined

  const reportFailure = (operation: string, error: unknown): void => {
    // Driver messages may include SQL, values or a remote connection string.
    trackBondFailure({
      bond,
      operation,
      error: { name: error instanceof Error ? error.name : 'unknown' },
    })
  }

  /**
   * Report a driver rejection and propagate it to the caller.
   * @param operation - Operation name recorded in analytics.
   * @param run - The driver call.
   * @returns The driver's result.
   */
  async function tracked<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      reportFailure(operation, error)
      throw error
    }
  }

  /** Remove the pooled connection before attempting its native teardown. */
  function disconnect(): void {
    const retiring = connection
    connection = undefined
    try {
      retiring?.disconnectSync()
    } catch (error) {
      reportFailure('disconnect', error)
      throw error
    }
  }

  /** Retire the connection without obscuring an earlier failure. */
  function discard(): void {
    try {
      disconnect()
    } catch (_error) {
      // disconnect already reported the driver failure and cleared the handle.
    }
  }

  /**
   * Reserve this pool's connection, opening it under the instance lock.
   * @param purpose - Reason for acquiring the lock.
   * @returns The connection and its release function.
   */
  async function hold(purpose: string): Promise<{ conn: DuckDBConnection; release: () => void }> {
    if (ended || closing) throw new Error(`${name}: this pool has been ended`)
    opening ??= tracked('connect', open).then(
      (instance) => (current = instance),
      (error: unknown) => {
        opening = undefined
        throw error
      },
    )
    const { instance, lock } = await opening
    const release = await lock.acquire(purpose, timeout)
    try {
      connection ??= await tracked('connect', () => instance.connect())
      return { conn: connection, release }
    } catch (error) {
      release()
      throw error
    }
  }

  const query = <T>(
    conn: DuckDBConnection,
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>> => {
    const params = values?.map(coerceDuckdbParam)
    return tracked('query', () => runDuckdbQuery<T>(conn, text, params))
  }
  const control = (
    conn: DuckDBConnection,
    command: 'BEGIN' | 'COMMIT' | 'ROLLBACK',
  ): Promise<QueryResult> => tracked(command.toLowerCase(), () => runDuckdbQuery(conn, command))

  /**
   * Order prepare, bind and run calls on a checkout so cleanup waits for all its statements.
   * @param conn - Checked-out connection.
   * @returns Its query method and a way to await pending statements.
   */
  function leasedQueries(
    conn: DuckDBConnection,
  ): Pick<DatabaseConnection, 'query'> & { settled: () => Promise<unknown> } {
    let tail: Promise<unknown> = Promise.resolve()
    return {
      query<T>(text: string, values?: unknown[]) {
        const result = tail.then(() => query<T>(conn, text, values))
        tail = result.catch((_error) => {
          // The caller receives the original rejection; cleanup can still run.
        })
        return result
      },
      settled: () => tail,
    }
  }

  /**
   * Close this connection and release its instance while holding the database lock.
   * @returns Resolves after releasing all owned resources.
   */
  async function closePool(): Promise<void> {
    if (!opening) {
      ended = true
      return
    }
    const { lock, close } = await opening
    // On timeout the owner keeps its live connection and end() can be retried.
    const release = await tracked('end', () => lock.acquire('end()', timeout))
    ended = true
    const failures: unknown[] = []
    try {
      try {
        disconnect()
      } catch (error) {
        failures.push(error)
      }
      try {
        close?.()
      } catch (error) {
        reportFailure('end', error)
        failures.push(error)
      }
    } finally {
      release()
    }
    if (failures.length > 1)
      throw new AggregateError(failures, 'Connection and instance teardown both failed', {
        cause: failures[0],
      })
    if (failures.length === 1) throw failures[0]
  }

  return {
    async query<T>(text: string, values?: unknown[]) {
      const active = getActiveTransaction()
      if (active && ownTransactions.has(active)) return active.query<T>(text, values)
      const held = await hold('query')
      try {
        return await query<T>(held.conn, text, values)
      } finally {
        held.release()
      }
    },
    async connect(): Promise<DatabaseConnection> {
      const active = getActiveTransaction()
      if (active && ownTransactions.has(active)) {
        throw new Error(
          `${name}: use the active transaction for queries before acquiring another connection`,
        )
      }
      const { conn, release } = await hold('connect()')
      const lease = leasedQueries(conn)
      let released = false
      return {
        async query<T>(text: string, values?: unknown[]) {
          if (released) throw new Error(`${name}: query on a released connection`)
          return lease.query<T>(text, values)
        },
        release() {
          if (released) return
          released = true
          // The borrower may have issued a raw BEGIN. Disconnect rolls back
          // unfinished work and clears any connection-local session state.
          void lease.settled().then(() => {
            discard()
            release()
          })
        },
      }
    },
    async transaction(): Promise<DatabaseTransaction> {
      const active = getActiveTransaction()
      if (active && ownTransactions.has(active)) {
        throw new Error(`${name}: use withTransaction() to join an active transaction`)
      }
      const { conn, release } = await hold('transaction()')
      try {
        await control(conn, 'BEGIN')
      } catch (error) {
        discard()
        release()
        throw error
      }

      const lease = leasedQueries(conn)
      let finishing: Promise<void> | undefined
      let terminalCommand: 'COMMIT' | 'ROLLBACK' | undefined
      const finish = (command: 'COMMIT' | 'ROLLBACK'): Promise<void> => {
        if (terminalCommand && terminalCommand !== command) {
          return Promise.reject(
            new Error(`${name}: cannot ${command} a transaction closed by ${terminalCommand}`),
          )
        }
        terminalCommand = command
        finishing ??= lease.settled().then(async () => {
          try {
            await control(conn, command)
          } catch (error) {
            // Closing the native session rolls back any uncommitted changes,
            // even when an explicit ROLLBACK itself failed. The next waiter
            // gets a fresh connection to the same instance.
            discard()
            throw error
          } finally {
            release()
          }
        })
        return finishing
      }
      const tx: DatabaseTransaction = {
        async query<T>(text: string, values?: unknown[]) {
          if (finishing) throw new Error(`${name}: query on a finished transaction`)
          return lease.query<T>(text, values)
        },
        commit: () => finish('COMMIT'),
        rollback: () => finish('ROLLBACK'),
        release() {
          if (finishing) return
          void finish('ROLLBACK').catch((_error) => {
            // release() is synchronous. control() reported the rollback and
            // finish() discarded its connection before releasing the lock.
          })
        },
      }
      ownTransactions.add(tx)
      return tx
    },
    end() {
      closing ??= closePool().finally(() => {
        if (!ended) closing = undefined
      })
      return closing
    },
    stats() {
      return { total: 1, idle: current?.lock.isLocked ? 0 : 1, waiting: current?.lock.waiting ?? 0 }
    },
  }
}

/**
 * Creates a pool over an embedded DuckDB instance, opened on first use.
 *
 * @param config - Database path, resource limits and acquisition timeout.
 * @returns A serialized database pool.
 */
export const createPool = (config?: DuckdbConfig): DatabasePool =>
  createDuckdbConnectionPool(
    'DuckDB',
    async () => {
      const handle = await acquireInstance(config)
      return { instance: handle.instance, lock: handle.lock, close: () => releaseInstance(handle) }
    },
    config?.acquireTimeoutMillis,
  )
