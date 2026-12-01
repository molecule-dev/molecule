/**
 * PGlite `DatabasePool` implementation.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions even when
// pool.js is imported directly (not through the package barrel).
import './secrets.js'
import type { Results } from '@electric-sql/pglite'

import { getLogger } from '@molecule/api-bond'
import type { DatabaseConnection, DatabaseTransaction, QueryResult } from '@molecule/api-database'
import { getActiveTransaction } from '@molecule/api-database'

import { onFailure, reportFailure } from './failures.js'
import { acquireInstance, type PgliteInstance, releaseInstance } from './instances.js'
import type { PgliteConfig, PglitePool } from './types.js'

/** Default wait for the single connection, matching the postgresql bond's connectionTimeoutMillis. */
const DEFAULT_ACQUIRE_TIMEOUT_MS = 10_000

// Persistent pools can share one physical session and therefore the same lock.
const transactionInstances = new WeakMap<DatabaseTransaction, PgliteInstance>()

/**
 * Converts a PGlite result into the core `QueryResult` shape. `rowCount`
 * follows node-postgres: rows returned for a SELECT, rows changed for
 * INSERT/UPDATE/DELETE, `null` for statements without a count (DDL).
 *
 * @param result - The PGlite result.
 * @returns The normalized result.
 */
function toQueryResult<T>(result: Results<T> | undefined): QueryResult<T> {
  if (!result) return { rows: [], rowCount: null, fields: [] }
  return {
    rows: result.rows,
    rowCount: result.rowCount ?? null,
    fields: result.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
  }
}

/**
 * Runs one query on an instance whose lock the caller already holds.
 *
 * With parameters it uses the extended protocol (one statement). Without
 * parameters it uses the simple protocol, like node-postgres does, so a
 * parameterless string may hold several statements; the LAST statement's
 * result is returned (node-postgres returns an array in that case).
 *
 * @param instance - The open instance.
 * @param text - SQL with `$1`, `$2`, … placeholders.
 * @param values - Parameter values.
 * @returns The normalized result.
 */
async function run<T>(
  instance: PgliteInstance,
  text: string,
  values?: unknown[],
): Promise<QueryResult<T>> {
  if (values && values.length > 0) {
    return toQueryResult(await instance.db.query<T>(text, values).catch(onFailure('query')))
  }
  const results = await instance.db.exec(text).catch(onFailure('query'))
  return toQueryResult(results[results.length - 1] as Results<T> | undefined)
}

/**
 * Creates a `DatabasePool` backed by PGlite.
 *
 * The database opens on first use, not here, so creating a pool is free and
 * synchronous. See {@link PgliteConfig} for where data is kept.
 *
 * @param config - Data directory, wait timeout and PGlite options.
 * @returns A pool over one PGlite connection.
 */
export const createPool = (config?: PgliteConfig): PglitePool => {
  const timeout = config?.acquireTimeoutMillis ?? DEFAULT_ACQUIRE_TIMEOUT_MS
  let opening: Promise<PgliteInstance> | null = null
  let opened: PgliteInstance | null = null
  let ended = false
  let closing: Promise<void> | undefined

  /**
   * Opens the instance once, on first use.
   *
   * @returns The open instance.
   */
  const instance = (): Promise<PgliteInstance> => {
    if (ended) return Promise.reject(new Error('PGlite: this pool has been ended'))
    if (!opening) {
      opening = acquireInstance(config)
        .catch(onFailure('connect'))
        .then((inst) => {
          opened = inst
          return inst
        })
      // A failed open can be retried by the next call.
      opening.catch((_error) => {
        // The same rejection reaches the caller awaiting `opening`; resetting
        // here only lets a later call try again.
        opening = null
      })
    }
    return opening
  }

  /**
   * Takes the connection lock and wraps it as a connection whose queries run
   * without re-taking the lock.
   *
   * @param purpose - Name used in timeout errors.
   * @returns The instance and a once-only release.
   */
  const hold = async (purpose: string): Promise<{ inst: PgliteInstance; release: () => void }> => {
    const inst = await instance()
    ensureIndependentCheckout(inst)
    const release = await inst.lock.acquire(purpose, timeout).catch(onFailure('acquire'))
    if (inst.needsRollback) {
      try {
        await inst.db.exec('ROLLBACK')
        inst.needsRollback = false
      } catch (error) {
        release()
        reportFailure('rollback', error)
        throw error
      }
    }
    return { inst, release }
  }

  const ensureIndependentCheckout = (inst: PgliteInstance): void => {
    const active = getActiveTransaction()
    if (active && transactionInstances.get(active) === inst) {
      throw new Error(
        'PGlite: use pool.query() inside withTransaction(); nested checkouts would leave the transaction',
      )
    }
  }

  /** A pool operation releases the single connection after its own statement. */
  const standalone = async <T>(
    purpose: string,
    operation: (inst: PgliteInstance) => Promise<T>,
  ): Promise<T> => {
    const { inst, release } = await hold(purpose)
    try {
      const result = await operation(inst)
      if (inst.db.isInTransaction())
        throw new Error('Use pool.connect() or withTransaction() for a PGlite transaction')
      return result
    } finally {
      inst.needsRollback = inst.db.isInTransaction()
      release()
    }
  }

  const pool: PglitePool = {
    get dataDir() {
      return opened?.dataDir
    },

    async query<T = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<QueryResult<T>> {
      const active = getActiveTransaction()
      if (
        active &&
        (!ended || closing) &&
        transactionInstances.get(active) === (opened ?? (await instance()))
      )
        return active.query<T>(text, values)
      return standalone('query', (inst) => run<T>(inst, text, values))
    },

    async exec(sql: string): Promise<void> {
      const active = getActiveTransaction()
      if (
        active &&
        (!ended || closing) &&
        transactionInstances.get(active) === (opened ?? (await instance()))
      ) {
        await active.query(sql)
        return
      }
      await standalone('exec', (inst) => inst.db.exec(sql).catch(onFailure('exec')))
    },

    async connect(): Promise<DatabaseConnection> {
      // A real dedicated connection: holds the single connection until
      // release(), so `BEGIN … COMMIT` on it cannot interleave with other work.
      const { inst, release } = await hold('connect()')
      let released = false
      let pending = 0
      return {
        async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
          if (released) throw new Error('PGlite: query on a released connection')
          pending++
          try {
            return await run<T>(inst, text, values)
          } finally {
            pending--
          }
        },
        release() {
          if (released) return
          released = true
          // A raw BEGIN on this checkout must not enclose the next borrower's work.
          inst.needsRollback = pending > 0 || inst.db.isInTransaction()
          release()
        },
      }
    },

    async transaction(): Promise<DatabaseTransaction> {
      const { inst, release } = await hold('transaction()')
      let outcome: 'COMMIT' | 'ROLLBACK' | undefined
      let completion: Promise<void> = Promise.resolve()
      try {
        await inst.db.exec('BEGIN')
      } catch (error) {
        inst.needsRollback = true
        release()
        reportFailure('begin', error)
        throw error
      }
      const send = async (command: 'COMMIT' | 'ROLLBACK'): Promise<void> => {
        try {
          const [result] = await inst.db.exec(command)
          if (command === 'COMMIT' && result?.command === 'ROLLBACK') {
            throw new Error('PGlite rolled back an aborted transaction during commit')
          }
        } catch (error) {
          inst.needsRollback = true
          reportFailure(command.toLowerCase(), error)
          throw error
        } finally {
          release()
        }
      }
      const finish = (command: 'COMMIT' | 'ROLLBACK'): Promise<void> => {
        if (outcome === command) return completion
        if (outcome && command === 'COMMIT')
          return Promise.reject(new Error('PGlite: transaction was rolled back'))
        if (outcome)
          return completion.catch((_error) => {
            // A cleanup rollback after commit waits for the already-reported commit outcome.
          })
        outcome = command
        completion = send(command)
        return completion
      }
      const tx: DatabaseTransaction = {
        async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
          if (outcome) throw new Error('PGlite: query on a finished transaction')
          return run<T>(inst, text, values)
        },
        release() {
          if (outcome) return
          void finish('ROLLBACK').catch((error: unknown) => {
            getLogger().error('PGlite: rollback on transaction release() failed', { error })
          })
        },
        commit: () => finish('COMMIT'),
        rollback: () => finish('ROLLBACK'),
      }
      transactionInstances.set(tx, inst)
      return tx
    },

    async end() {
      if (opened) ensureIndependentCheckout(opened)
      if (ended) return closing
      ended = true
      if (!opening) return
      const current = opening
      closing = (async () => {
        const inst = await current
        let release: () => void
        try {
          ensureIndependentCheckout(inst)
          release = await inst.lock.acquire('end()', timeout)
        } catch (error) {
          // A timeout leaves the instance owned by this pool and safe to retry.
          ended = false
          reportFailure('acquire', error)
          throw error
        }
        try {
          await releaseInstance(inst).catch(onFailure('end'))
        } finally {
          release()
        }
      })()
      try {
        await closing
      } finally {
        closing = undefined
      }
    },

    stats() {
      const lock = opened?.lock
      return {
        total: 1,
        idle: lock?.isLocked ? 0 : 1,
        waiting: lock?.waiting ?? 0,
      }
    },
  }

  return pool
}
