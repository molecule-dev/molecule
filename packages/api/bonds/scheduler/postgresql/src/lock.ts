/**
 * Per-task PostgreSQL session advisory locks.
 *
 * One dedicated connection per scheduler provider holds a session lock for the
 * DURATION of each task run. Two instances tick on their own timers; only the
 * one that wins the lock runs the handler, so a scheduled task runs once across
 * the platform per tick.
 *
 * A session lock is released by the backend when the connection ends, so an
 * instance that crashes mid-run does not leave the task locked.
 *
 * @module
 */

import pg from 'pg'

import { getLogger } from '@molecule/api-bond'
import type { SchedulerTaskRunLock } from '@molecule/api-scheduler'

/**
 * One run lock backed by a dedicated PostgreSQL connection.
 */
export interface PostgresTaskRunLock extends SchedulerTaskRunLock {
  /** {@inheritDoc SchedulerTaskRunLock.close} */
  close(): Promise<void>
}

/**
 * Derive a stable 31-bit advisory-lock key from a task name.
 *
 * The name is the contract shared by every instance: the same task must map to
 * the same key in every process, so the hash is fixed rather than salted.
 * FNV-1a over UTF-16 code units, masked to 31 bits (the second key of
 * `pg_try_advisory_lock(classId, objectId)` is a signed int4).
 *
 * @param taskName - The scheduler task name.
 * @returns A non-negative 31-bit integer.
 */
export function advisoryKeyForTask(taskName: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < taskName.length; index++) {
    hash ^= taskName.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 1
}

/**
 * Build a run lock over a dedicated PostgreSQL connection.
 *
 * The connection is opened lazily on the first run and re-opened after a
 * failure. A lock query that cannot reach the database returns `false` (the
 * run is skipped) unless `runUncoordinatedOnLockError` is set.
 *
 * @param options - Connection string, advisory-lock class id and failure policy.
 * @returns The run lock.
 */
export function createPostgresTaskRunLock(options: {
  connectionString?: string
  lockClassId?: number
  runUncoordinatedOnLockError?: boolean
  /**
   * Open and connect a client. Injected by tests (and by a host that owns its
   * connection settings); the default creates a `pg.Client` from the
   * connection string.
   *
   * @param connectionString - The resolved connection string.
   * @returns A connected client.
   */
  connect?: (connectionString: string) => Promise<pg.Client>
}): PostgresTaskRunLock {
  const logger = getLogger()
  const lockClassId = options.lockClassId ?? 8675311
  let client: pg.Client | null = null
  let opening: Promise<pg.Client> | null = null
  let closed = false

  /**
   * Get or open the dedicated lock connection.
   *
   * @returns A connected client.
   */
  const openClient = async (): Promise<pg.Client> => {
    const connectionString = options.connectionString ?? process.env.DATABASE_URL
    if (!connectionString) {
      throw new Error(
        'The PostgreSQL scheduler needs DATABASE_URL (or an explicit connectionString): a per-task ' +
          'advisory lock is how one scheduled run happens across every API instance.',
      )
    }
    const next = options.connect
      ? await options.connect(connectionString)
      : new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 })
    if (!options.connect) await next.connect()
    next.on('error', (error) => {
      // The lock is gone with the session; the next run opens a fresh
      // connection. The in-flight run cannot be stopped, so log it loudly.
      logger.warn('Scheduler lock connection error', diagnostic(error))
      if (client === next) client = null
    })
    next.on('end', () => {
      if (client === next) client = null
    })
    client = next
    return next
  }

  const getClient = (): Promise<pg.Client> => {
    if (client) return Promise.resolve(client)
    opening ??= openClient().finally(() => {
      opening = null
    })
    return opening
  }

  // PostgreSQL advisory locks are reentrant within a session. Reserve the key
  // locally before awaiting PostgreSQL and keep it reserved until unlock.
  const leases = new Map<number, ReturnType<typeof setTimeout> | null>()

  /**
   * Release one task's advisory lock.
   *
   * @param connection - The connection that holds it.
   * @param key - The task's lock key.
   * @param taskName - The task name (for the log line).
   */
  const releaseTaskLock = async (
    connection: pg.Client,
    key: number,
    taskName: string,
  ): Promise<void> => {
    try {
      await connection.query('SELECT pg_advisory_unlock($1, $2)', [lockClassId, key])
    } catch (error) {
      if (client === connection) client = null
      // The unlock query explains why this session is discarded.
      void connection.end().catch((_error) => undefined)
      logger.debug(`Scheduler task '${taskName}' lock release failed`, diagnostic(error))
    }
  }

  return {
    async runExclusive(
      taskName: string,
      run: () => Promise<void>,
      runOptions?: { holdMs?: number },
    ): Promise<boolean> {
      const key = advisoryKeyForTask(taskName)
      if (closed || leases.has(key)) return false
      leases.set(key, null)

      let connection: pg.Client | undefined
      try {
        try {
          connection = await getClient()
          if (closed) return false
          const { rows } = await connection.query<{ locked: boolean }>(
            'SELECT pg_try_advisory_lock($1, $2) AS locked',
            [lockClassId, key],
          )
          if (closed || rows[0]?.locked !== true) return false
        } catch (error) {
          if (connection) {
            if (client === connection) client = null
            // The failed lock query is reported below.
            void connection.end().catch((_error) => undefined)
          }
          if (closed) return false
          if (options.runUncoordinatedOnLockError) {
            logger.warn(`Scheduler task '${taskName}' ran without a lock`, diagnostic(error))
            await run()
            return true
          }
          logger.warn(`Scheduler task '${taskName}' skipped: lock unavailable`, diagnostic(error))
          return false
        }

        try {
          await run()
        } catch (error) {
          await releaseTaskLock(connection, key, taskName)
          throw error
        }

        const holdMs = Math.max(0, runOptions?.holdMs ?? 0)
        if (closed || !Number.isFinite(holdMs) || holdMs === 0) {
          if (!closed) await releaseTaskLock(connection, key, taskName)
        } else {
          const heldConnection = connection
          const timer = setTimeout(() => {
            void releaseTaskLock(heldConnection, key, taskName).finally(() => leases.delete(key))
          }, holdMs)
          timer.unref?.()
          leases.set(key, timer)
        }
        return true
      } finally {
        if (leases.get(key) === null) leases.delete(key)
      }
    },

    async close(): Promise<void> {
      closed = true
      for (const timer of leases.values()) if (timer) clearTimeout(timer)
      leases.clear()
      await opening?.catch((error) => {
        logger.debug('Scheduler lock connection ended before startup', diagnostic(error))
      })
      const current = client
      client = null
      if (current) {
        try {
          await current.end()
        } catch (error) {
          logger.debug('Scheduler lock connection close failed', diagnostic(error))
        }
      }
    },
  }
}

/** Return a diagnostic that omits connection and handler data. */
function diagnostic(error: unknown): { errorType: string } {
  return { errorType: error instanceof Error ? error.constructor.name : typeof error }
}
