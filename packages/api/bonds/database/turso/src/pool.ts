/**
 * A `DatabasePool` over Turso's Hrana v2 HTTP pipeline API.
 *
 * - `query()` outside a transaction opens a stream, runs the statement and
 *   closes the stream in ONE request.
 * - `transaction()` opens a stream, runs `BEGIN IMMEDIATE` on it, and every
 *   statement of the transaction rides the same stream (baton) until `COMMIT`
 *   or `ROLLBACK` closes it. Inside `withTransaction()` the CRUD helpers and
 *   `query()` join that stream automatically.
 * - `connect()` checks out a dedicated stream for statements that must share a
 *   connection (a manual `BEGIN` … `COMMIT`); `release()` rolls back anything
 *   left open and closes it.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the runtime
// registry is populated even when pool.js is imported directly (not through the
// package barrel).
import './secrets.js'

import type { DatabaseConnection, DatabasePool, DatabaseTransaction } from '@molecule/api-database'
import { getActiveTransaction } from '@molecule/api-database'

import { resolveEndpoint } from './client.js'
import { TursoSqlError } from './errors.js'
import { convertPlaceholders, opensTransaction } from './sql-text.js'
import { HranaStream, type StepOutcome, type StreamStep } from './stream.js'
import { reportTursoFailure } from './telemetry.js'
import type { HranaStmtResult, TursoConfig, TursoQueryResult } from './types.js'
import { encodeValue, toQueryResult } from './values.js'

/**
 * `IMMEDIATE` takes the write lock up front, as libSQL's own client does for
 * write transactions: a deferred transaction that reads and then writes can
 * fail with SQLITE_BUSY halfway through when another writer got there first.
 */
const BEGIN_SQL = 'BEGIN IMMEDIATE'

/**
 * Raises a statement's error outcome (reporting it first), or returns its result.
 * @param outcome - What the statement produced.
 * @param sql - The statement as sent.
 * @param operation - The operation name telemetry records.
 * @returns The statement result.
 */
function expectOk(outcome: StepOutcome, sql: string, operation: string): HranaStmtResult {
  if (outcome.ok) return outcome.result
  const error = new TursoSqlError(outcome.error, sql)
  reportTursoFailure(operation, error.code ?? 'TursoSqlError')
  throw error
}

/**
 * Converts placeholders and encodes values for one statement.
 * @param text - SQL with `$N` or `?` placeholders.
 * @param values - The parameter values.
 * @returns The statement ready to send.
 */
function toStep(text: string, values?: unknown[]): StreamStep {
  const converted = convertPlaceholders(text, values)
  return { sql: converted.text, args: converted.values.map(encodeValue) }
}

/**
 * Runs one statement on a stream and returns the core query result.
 * @param stream - The stream to run on.
 * @param step - The statement.
 * @param close - Whether the same request closes the stream.
 * @returns The query result.
 */
async function runStep<T>(
  stream: HranaStream,
  step: StreamStep,
  close: boolean,
): Promise<TursoQueryResult<T>> {
  const [outcome] = await stream.execute([step], 'query', close)
  return toQueryResult<T>(expectOk(outcome, step.sql, 'query'))
}

/**
 * Rolls back and closes a stream without waiting (for the synchronous
 * `release()`). A failure is already reported by the client, and the server
 * ends an abandoned stream — and its transaction — on its own.
 * @param stream - The stream to abandon.
 */
function abandon(stream: HranaStream): void {
  stream.rollbackAndClose('rollback').catch((_error) => {
    // Intentional: reported by executePipeline already; nothing awaits release().
  })
}

/**
 * Creates a `DatabasePool` backed by a Turso database.
 *
 * Nothing is read or sent at creation: the URL and token are resolved from
 * `config` and the environment on every request, so the pool can be created at
 * import time and configured later.
 *
 * @param config - Explicit configuration; omitted fields come from `TURSO_*` env vars.
 * @returns A pool the DataStore (or raw `query()`) runs against.
 */
export const createPool = (config: TursoConfig = {}): DatabasePool => {
  const foreignKeys = config.foreignKeys !== false
  const endpoint = (): ReturnType<typeof resolveEndpoint> => resolveEndpoint(config)
  const transactions = new WeakSet<DatabaseTransaction>()
  const streams = new Set<HranaStream>()
  let ended = false

  const assertUsable = (): void => {
    if (ended) throw new Error('This Turso pool has been ended.')
  }
  const assertOutsideTransaction = (): void => {
    const active = getActiveTransaction()
    if (active && transactions.has(active)) {
      throw new Error('Already inside a Turso transaction. Use withTransaction() to join it.')
    }
  }
  const openStream = (): HranaStream => {
    const stream = new HranaStream(endpoint, foreignKeys)
    streams.add(stream)
    return stream
  }

  const pool: DatabasePool = {
    async query<T = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<TursoQueryResult<T>> {
      const active = getActiveTransaction()
      if (active && transactions.has(active)) {
        const result = await active.query<T>(text, values)
        return { lastInsertRowid: null, ...result }
      }
      assertUsable()
      const step = toStep(text, values)
      if (opensTransaction(step.sql)) {
        // Each pool.query() runs on its own stream, which closes right after:
        // a BEGIN here would be rolled back at once and the writes after it
        // would commit one by one. Refuse it instead of pretending.
        throw new Error(
          'Turso: pool.query() runs every statement on its own connection, so a BEGIN here cannot span the statements after it. Use withTransaction() from @molecule/api-database (the CRUD helpers and query() join it), or pool.connect() for a manual transaction.',
        )
      }
      return runStep<T>(new HranaStream(endpoint, foreignKeys), step, true)
    },

    async connect(): Promise<DatabaseConnection> {
      assertOutsideTransaction()
      assertUsable()
      const stream = openStream()
      let released = false
      return {
        async query<T = Record<string, unknown>>(
          text: string,
          values?: unknown[],
        ): Promise<TursoQueryResult<T>> {
          if (released) throw new Error('This Turso connection has been released.')
          return runStep<T>(stream, toStep(text, values), false)
        },
        release() {
          if (released) return
          released = true
          streams.delete(stream)
          // ROLLBACK first: a manual BEGIN left open must not commit, whatever
          // the server does with the connection afterwards.
          abandon(stream)
        },
      }
    },

    async transaction(): Promise<DatabaseTransaction> {
      assertOutsideTransaction()
      assertUsable()
      const stream = openStream()
      try {
        const [begun] = await stream.execute([{ sql: BEGIN_SQL, args: [] }], 'begin')
        expectOk(begun, BEGIN_SQL, 'begin')
      } catch (error) {
        streams.delete(stream)
        abandon(stream)
        throw error
      }

      let finished = false
      const finish = (): void => {
        finished = true
        streams.delete(stream)
      }
      const tx: DatabaseTransaction = {
        async query<T = Record<string, unknown>>(
          text: string,
          values?: unknown[],
        ): Promise<TursoQueryResult<T>> {
          if (finished) throw new Error('This Turso transaction is no longer active.')
          return runStep<T>(stream, toStep(text, values), false)
        },
        release() {
          if (finished) return
          finish()
          abandon(stream)
        },
        async commit() {
          if (finished) throw new Error('This Turso transaction is no longer active.')
          finish()
          // COMMIT and close in one request: if COMMIT fails (a deferred
          // constraint, SQLITE_BUSY) the close rolls the transaction back.
          const [committed] = await stream.execute([{ sql: 'COMMIT', args: [] }], 'commit', true)
          expectOk(committed, 'COMMIT', 'commit')
        },
        async rollback() {
          if (finished) return
          finish()
          // A stream the server already ended took its transaction with it, so
          // this sends nothing then (see HranaStream.rollbackAndClose).
          await stream.rollbackAndClose('rollback')
        },
      }
      transactions.add(tx)
      return tx
    },

    async end() {
      if (ended) return
      ended = true
      const open = [...streams]
      streams.clear()
      // Wait for every rollback-and-close so a graceful shutdown does not exit
      // with requests in flight. A failure is already reported by the client,
      // and the server ends an unclosed stream (rolling it back) on its own.
      await Promise.allSettled(open.map((stream) => stream.rollbackAndClose('rollback')))
    },
  }

  return pool
}
