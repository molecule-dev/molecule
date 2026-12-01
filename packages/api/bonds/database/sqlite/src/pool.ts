/**
 * SQLite DatabasePool implementation using better-sqlite3.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when pool.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import type {
  DatabaseConnection,
  DatabasePool,
  DatabaseTransaction,
  QueryResult,
} from '@molecule/api-database'
import { getActiveTransaction } from '@molecule/api-database'

import { configuredDatabasePath, openDatabase } from './connection.js'
import { sqliteOperation } from './telemetry.js'
import type { SqliteConfig } from './types.js'
import { coerceSqliteParam, convertPlaceholders, normalizeSqliteRows } from './utilities.js'

/** How long an operation may wait for the connection before it fails. */
const QUEUE_WAIT_LIMIT_MS = 30_000

/** How much of a failing statement the error message carries (whitespace-collapsed). */
const STATEMENT_IN_MESSAGE_CAP = 200

/**
 * Runs `statement` and, when better-sqlite3 throws, names the statement that failed.
 *
 * better-sqlite3's errors carry a code (`SQLITE_MISMATCH`, `SQLITE_CONSTRAINT_NOTNULL`) but
 * no SQL. A `SqliteError: datatype mismatch` arrives with a stack into this file and
 * nothing else, so finding the statement means grepping every `create(` call to see which
 * table the insert was aimed at. Postgres' driver
 * hands back `table` and `column` on the same class of failure; SQLite's hands back nothing.
 *
 * The error keeps its class and its `code` (it is mutated, not replaced): its message gains
 * the statement on one line, and `sql` carries the statement whole. The bound VALUES are
 * never part of either — they hold whatever the caller was storing.
 *
 * @param sql - The statement as the driver received it (after placeholder conversion).
 * @param run - Runs the statement and returns its result.
 * @returns Whatever `run` returned.
 */
function withStatementContext<T>(sql: string, run: () => T): T {
  try {
    return sqliteOperation('query', run)
  } catch (error) {
    if (error instanceof Error && !(error as { sql?: unknown }).sql) {
      const oneLine = sql.replace(/\s+/g, ' ').trim().slice(0, STATEMENT_IN_MESSAGE_CAP)
      Reflect.set(error, 'sql', sql)
      Reflect.set(error, 'message', `${error.message} — in: ${oneLine}`)
    }
    throw error
  }
}

/**
 * Serializes access to the ONE shared better-sqlite3 connection so
 * transactions and ordinary queries never interleave.
 *
 * better-sqlite3 has no concept of separate transaction-scoped connections —
 * `BEGIN`/`COMMIT`/`ROLLBACK` apply to the SAME handle every `pool.query()`
 * call also uses. Without this queue: (a) two concurrent `transaction()`
 * calls race `BEGIN` and the second throws "cannot start a transaction
 * within a transaction", and (b) an unrelated `pool.query()` issued while a
 * transaction is open silently runs INSIDE it and can be discarded by that
 * transaction's `rollback()`. Every operation (plain query or transaction)
 * acquires this queue in FIFO order; a transaction holds it for its whole
 * lifetime (`BEGIN` → … → `COMMIT`/`ROLLBACK`) so nothing else touches the
 * connection until it releases.
 */
class OperationQueue {
  readonly transactions = new WeakSet<DatabaseTransaction>()
  pools = 0
  private locked = false
  private waiters: Array<() => void> = []

  /**
   * Reserves the next slot in the queue, resolving once every
   * previously-queued operation has released. The caller MUST call the
   * returned release function exactly once (even on error) — an operation
   * that never releases blocks every queued operation until its wait limit.
   *
   * @param waitLimitMs - How long to wait before rejecting (default 30 s).
   * @returns A release function that unblocks the next queued operation.
   */
  acquire(waitLimitMs = QUEUE_WAIT_LIMIT_MS): Promise<() => void> {
    const release = (): void => {
      const next = this.waiters.shift()
      if (next) {
        next()
      } else {
        this.locked = false
      }
    }

    if (!this.locked) {
      this.locked = true
      return Promise.resolve(release)
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter = (): void => {
        clearTimeout(timer)
        this.locked = true
        resolve(release)
      }
      // A query issued INSIDE a transaction through the pool (not through the
      // transaction) waits for that transaction, which waits for it: a
      // deadlock with no error. Fail with the fix instead of hanging.
      const timer =
        waitLimitMs > 0
          ? setTimeout(() => {
              this.waiters = this.waiters.filter((w) => w !== waiter)
              reject(
                new Error(
                  `SQLite: waited ${waitLimitMs / 1000}s behind an open transaction. If this call is part of that transaction, run the work in withTransaction() from @molecule/api-database (the CRUD helpers and query() join it), or use the transaction's own query().`,
                ),
              )
            }, waitLimitMs)
          : undefined
      this.waiters.push(waiter)
    })
  }
}

// Two configured in-memory pools can share one native handle, so they also
// share the lock and the transaction context for that handle.
const queues = new WeakMap<ReturnType<typeof openDatabase>['db'], OperationQueue>()

/**
 * Creates a SQLite DatabasePool backed by better-sqlite3.
 *
 * @param config - SQLite configuration options.
 * @returns A DatabasePool wrapping a synchronous better-sqlite3 connection.
 */
export const createPool = (config?: SqliteConfig): DatabasePool => {
  const logger = getLogger()

  // The configured database (no `path`) is the one the migrator opened: with SQLITE_PATH=:memory:
  // it is the same connection, or the pool would start on an empty database.
  const opened = sqliteOperation('connect', () =>
    openDatabase(config?.path ?? configuredDatabasePath(), config?.path === undefined),
  )
  const db = opened.db
  try {
    sqliteOperation('configure', () => {
      db.pragma('busy_timeout = 5000')
      if (config?.walMode !== false) db.pragma('journal_mode = WAL')
      db.pragma(config?.foreignKeys === false ? 'foreign_keys = OFF' : 'foreign_keys = ON')
    })
  } catch (error) {
    opened.release()
    throw error
  }

  logger.debug('SQLite database opened')

  const queue = queues.get(db) ?? new OperationQueue()
  queues.set(db, queue)
  queue.pools++
  let ending: Promise<void> | undefined
  const acquire = (): Promise<() => void> => {
    if (ending) throw new Error('SQLite pool has been ended.')
    return queue.acquire()
  }
  const assertOutsideTransaction = (): void => {
    const active = getActiveTransaction()
    if (active && queue.transactions.has(active)) {
      throw new Error('Already inside a SQLite transaction. Use withTransaction() to join it.')
    }
  }

  /** Clear any open native transaction before releasing its connection to the next caller. */
  function rollbackOpenTransaction(): void {
    try {
      if (db.inTransaction) sqliteOperation('rollback', () => db.exec('ROLLBACK'))
    } catch (error) {
      // Discard a native handle that cannot be reset. Every pool sharing the
      // handle must stop using it, even if another pool still holds a reference.
      try {
        sqliteOperation('close', opened.closeDatabase)
      } catch (closeError) {
        throw new AggregateError([error, closeError], 'SQLite rollback and close failed.', {
          cause: closeError,
        })
      }
      throw error
    }
  }

  /**
   * Runs one statement against the shared connection. Does NOT acquire the
   * `OperationQueue` itself — callers (plain `query()` and an open
   * transaction's `query()`) are responsible for holding a slot first, so
   * this can be called either standalone (one acquire/release per call) or
   * repeatedly while a transaction already holds the queue.
   *
   * @param text - SQL text with `$N` placeholders (converted to `?`).
   * @param values - Positional parameter values.
   * @returns The query result (rows + rowCount).
   */
  function runStatement<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): QueryResult<T> {
    const { text: sql, values: rawParams } = convertPlaceholders(text, values)
    // better-sqlite3 only binds numbers/strings/bigints/buffers/null — coerce
    // booleans → 0/1 and objects/arrays → JSON text so create()/update() with a
    // boolean or jsonb value don't crash at bind time.
    const params = rawParams.map(coerceSqliteParam)

    // `prepare` (unknown table/column, syntax) and `all`/`run` (datatype mismatch,
    // constraint failures) throw from different places, so the whole execution is wrapped:
    // whichever of them fails, the error names the statement (see `withStatementContext`).
    return withStatementContext<QueryResult<T>>(sql, () => {
      const stmt = db.prepare(sql)

      // Dispatch on better-sqlite3's own `Statement.reader` flag — true for ANY
      // statement that returns rows (SELECT, WITH…SELECT CTEs, VALUES, PRAGMA,
      // INSERT/UPDATE/DELETE…RETURNING). The old string heuristic
      // (`startsWith('SELECT') || includes('RETURNING')`) misrouted CTEs and
      // PRAGMAs to `stmt.run()`, which better-sqlite3 executes WITHOUT returning
      // rows — so a perfectly valid raw `query('WITH … SELECT …')` silently came
      // back as `rows: []`, indistinguishable from a genuinely empty result.
      if (stmt.reader) {
        const rows = (params.length > 0 ? stmt.all(...params) : stmt.all()) as Record<
          string,
          unknown
        >[]
        // Round-trip storage form back to JS types (0/1 → boolean, JSON text →
        // value) using the declared column types, matching the Postgres driver.
        return {
          rows: normalizeSqliteRows<T>(rows, stmt.columns()),
          rowCount: rows.length,
        }
      }

      // INSERT/UPDATE/DELETE without RETURNING (and other non-reader statements)
      const result = params.length > 0 ? stmt.run(...params) : stmt.run()
      return {
        rows: [] as T[],
        rowCount: result.changes,
      }
    })
  }

  const pool: DatabasePool = {
    async query<T = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<QueryResult<T>> {
      const active = getActiveTransaction()
      if (active && queue.transactions.has(active)) return active.query<T>(text, values)
      // Acquire the queue for this ONE statement — if a transaction is
      // currently open, this waits until it commits/rolls back instead of
      // running INSIDE it (see `OperationQueue`).
      const release = await acquire()
      try {
        const result = runStatement<T>(text, values)
        if (db.inTransaction) {
          rollbackOpenTransaction()
          throw new Error('Use pool.connect() or withTransaction() to open a SQLite transaction.')
        }
        return result
      } finally {
        release()
      }
    },

    async connect(): Promise<DatabaseConnection> {
      assertOutsideTransaction()
      const unlock = await acquire()
      let released = false
      return {
        async query<T = Record<string, unknown>>(
          text: string,
          values?: unknown[],
        ): Promise<QueryResult<T>> {
          if (released) throw new Error('SQLite connection has been released.')
          return runStatement<T>(text, values)
        },
        release() {
          if (released) return
          released = true
          try {
            rollbackOpenTransaction()
          } finally {
            unlock()
          }
        },
      }
    },

    async transaction(): Promise<DatabaseTransaction> {
      assertOutsideTransaction()
      // Hold the queue for the WHOLE transaction lifetime (BEGIN → … →
      // COMMIT/ROLLBACK) — a concurrent transaction() or plain query() call
      // queues behind this one instead of racing BEGIN or running inside it.
      const release = await acquire()
      try {
        sqliteOperation('begin', () => db.exec('BEGIN'))
      } catch (error) {
        release()
        throw error
      }

      let finished = false
      const assertActive = (): void => {
        if (finished || !db.inTransaction)
          throw new Error('SQLite transaction is no longer active.')
      }
      const rollback = (): void => {
        if (finished) return
        finished = true
        try {
          // A constraint's ON CONFLICT ROLLBACK can already have ended it.
          rollbackOpenTransaction()
        } finally {
          release()
        }
      }
      const conn: DatabaseTransaction = {
        async query<T = Record<string, unknown>>(
          text: string,
          values?: unknown[],
        ): Promise<QueryResult<T>> {
          // Already holds the queue slot acquired above — call the shared
          // executor directly, do NOT re-acquire (that would deadlock).
          assertActive()
          return runStatement<T>(text, values)
        },
        release: rollback,
        async commit() {
          if (finished) throw new Error('SQLite transaction is no longer active.')
          try {
            assertActive()
            sqliteOperation('commit', () => db.exec('COMMIT'))
          } catch (error) {
            // A deferred FK constraint can fail COMMIT and leave the
            // transaction open. Roll it back before unblocking the pool.
            try {
              rollback()
            } catch (cleanupError) {
              throw new AggregateError(
                [error, cleanupError],
                'SQLite commit and rollback failed.',
                {
                  cause: cleanupError,
                },
              )
            }
            throw error
          }
          finished = true
          release()
        },
        async rollback() {
          rollback()
        },
      }
      queue.transactions.add(conn)
      return conn
    },

    async end() {
      assertOutsideTransaction()
      ending ??= queue.acquire(0).then((release) => {
        try {
          if (--queue.pools === 0 && db.open) sqliteOperation('close', opened.closeDatabase)
          logger.debug('SQLite pool ended')
        } finally {
          release()
        }
      })
      return ending
    },

    stats() {
      return { total: 1, idle: 1, waiting: 0 }
    },
  }

  return pool
}
