/**
 * SQLite engine built on `@sqlite.org/sqlite-wasm`: supports the persistent
 * `opfs-sahpool` VFS in dedicated workers and the in-memory backend in both
 * browsers and Node (`@molecule/app-local-database-sqlite-wasm/testing`).
 *
 * @module
 */

import type { Database, SAHPoolUtil, Sqlite3Static } from '@sqlite.org/sqlite-wasm'

import {
  isQuotaError,
  type LocalDatabaseBackend,
  LocalDbError,
  type SqlParams,
  type SqlValue,
  toLocalDbError,
} from '@molecule/app-local-database'

import type { SqlEngine } from './engine.js'
import type { QueryResult, RunResult } from './protocol.js'

const SQLITE_IOERR = 10
const SQLITE_FULL = 13
const SQLITE_IOERR_WRITE = SQLITE_IOERR | (3 << 8)

/** OPFS SAH pool target options passed to {@link openOnOpfs}. */
export interface OpfsTarget {
  /** SQLite VFS name registered for this pool. */
  vfs: string
  /** Absolute OPFS directory owned exclusively by the pool. */
  directory: string
  /** Returns and clears the most recent error reported by the OPFS VFS error channel. */
  takeStorageError?: () => unknown
  /** Cleans up any leftover directory entries after `pool.removeVfs()`. */
  removeLeftovers?: () => Promise<void>
  /** Delay helper used while retrying a pool whose handles are being released by a prior owner. */
  sleep: (ms: number) => Promise<void>
  /** Optional list of superseded lower-priority backends left on disk (`supersede: false`). */
  supersededBackends?: LocalDatabaseBackend[]
}

/** Whether an error indicates the pool's sync handles are still held by a closing worker. */
const isHeld = (error: unknown): boolean => {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  return /NoModificationAllowedError|Access Handles? cannot be created|InvalidStateError/i.test(
    text,
  )
}

const resultCode = (error: unknown): number | undefined =>
  typeof error === 'object' &&
  error !== null &&
  'resultCode' in error &&
  typeof error.resultCode === 'number'
    ? error.resultCode
    : undefined

/**
 * Classifies whether a SQLite error + VFS cause on OPFS represents storage
 * quota exhaustion.
 *
 * Browsers that throw from `SyncAccessHandle.write()` surface `QuotaExceededError`.
 * Chromium instead returns a short/invalid byte count from `write()`, which
 * `@sqlite.org/sqlite-wasm`'s `opfs-sahpool` VFS turns into `SQLITE_IOERR` /
 * `SQLITE_IOERR_WRITE` with VFS error `"Unknown write() failure."`.
 *
 * @param code - SQLite primary or extended result code.
 * @param cause - Optional VFS-channel error captured during the failed call.
 * @param onOpfs - Whether the database is running on the OPFS SAH pool VFS.
 * @returns `true` if the failure represents storage quota exhaustion.
 */
export function isOpfsQuotaFailure(
  code: number | undefined,
  cause: unknown,
  onOpfs: boolean,
): boolean {
  if (isQuotaError(cause)) return true
  if (code === undefined) return false
  if ((code & 0xff) === SQLITE_FULL) return true
  if (!onOpfs) return false
  if (code === SQLITE_IOERR_WRITE) return true
  return (
    (code & 0xff) === SQLITE_IOERR &&
    cause instanceof Error &&
    /write\(\) failure/i.test(cause.message)
  )
}

/**
 * Installs the OPFS SAH pool VFS, retrying for ~4.35 seconds when handles are
 * still being released by a previous owning tab.
 *
 * Always sets `preserveOnInitFailure: true` so a failed attempt never deletes
 * existing pool files.
 *
 * @param sqlite3 - Initialized `@sqlite.org/sqlite-wasm` runtime.
 * @param target - OPFS pool target options.
 * @returns Installed {@link SAHPoolUtil}.
 */
async function installPool(sqlite3: Sqlite3Static, target: OpfsTarget): Promise<SAHPoolUtil> {
  const delays = [50, 100, 200, 400, 800, 1200, 1600]
  for (let attempt = 0; ; attempt++) {
    try {
      // `forceReinitIfPreviouslyFailed` (SQLite 3.47+) is supported at runtime
      // even when omitted from older `@sqlite.org/sqlite-wasm` typings.
      const options = {
        name: target.vfs,
        directory: target.directory,
        initialCapacity: 6,
        preserveOnInitFailure: true,
        forceReinitIfPreviouslyFailed: attempt > 0,
      }
      return await sqlite3.installOpfsSAHPoolVfs(options)
    } catch (error) {
      const delay = delays[attempt]
      if (delay === undefined || !isHeld(error)) throw error
      await target.sleep(delay)
    }
  }
}

/** Wraps an initialized SQLite database handle (OPFS or memory) as a {@link SqlEngine}. */
function wrap(
  sqlite3: Sqlite3Static,
  db: Database,
  target: OpfsTarget | null,
  pool: SAHPoolUtil | null,
): SqlEngine {
  const version = sqlite3.version.libVersion
  let open = true

  const fail = (error: unknown): never => {
    const code = resultCode(error)
    const cause = target?.takeStorageError?.()
    if (isOpfsQuotaFailure(code, cause, pool !== null)) {
      throw new LocalDbError(
        'quota-exceeded',
        error instanceof Error ? error.message : String(error),
        {
          ...(code === undefined ? {} : { sqliteCode: code }),
          ...(cause === undefined ? {} : { cause }),
        },
      )
    }
    throw toLocalDbError(error, code)
  }

  const done = (before: number): RunResult => ({
    changes: db.changes(true) - before,
    lastInsertRowId: Number(sqlite3.capi.sqlite3_last_insert_rowid(db)),
  })

  const bind = (params?: SqlParams): never => params as never

  const need = (): void => {
    if (!open) throw new LocalDbError('closed', 'The local database is closed.')
  }

  return {
    backend: pool ? 'opfs' : 'memory',
    persistent: pool !== null,
    label: `sqlite-wasm ${version} (${pool ? 'opfs-sahpool' : 'memory'})`,
    ...(target?.supersededBackends?.length
      ? { supersededBackends: [...target.supersededBackends] }
      : {}),
    async exec(sql, params) {
      need()
      const before = db.changes(true)
      try {
        if (params === undefined) db.exec(sql)
        else db.exec({ sql, bind: bind(params) })
      } catch (error) {
        return fail(error)
      }
      return done(before)
    },
    async execMany(sql, sets) {
      need()
      const before = db.changes(true)
      try {
        const statement = db.prepare(sql)
        try {
          for (const set of sets) {
            if (set.length > 0) statement.bind(set as never)
            statement.stepReset()
          }
        } finally {
          statement.finalize()
        }
      } catch (error) {
        return fail(error)
      }
      return done(before)
    },
    async query(sql, params): Promise<QueryResult> {
      need()
      const columns: string[] = []
      try {
        const rows = db.exec({
          sql,
          ...(params === undefined ? {} : { bind: bind(params) }),
          rowMode: 'array',
          columnNames: columns,
          returnValue: 'resultRows',
        }) as SqlValue[][]
        return { columns, rows }
      } catch (error) {
        return fail(error)
      }
    },
    async close() {
      if (!open) return
      open = false
      db.close()
      // Release pool sync access handles immediately so the next owning tab can acquire them.
      pool?.pauseVfs()
    },
    async destroy() {
      if (open) {
        open = false
        db.close()
      }
      if (pool) {
        if (pool.isPaused()) await pool.unpauseVfs()
        await pool.removeVfs()
      }
      await target?.removeLeftovers?.()
    },
  }
}

const tune = (db: Database): void => {
  // Keep temp B-trees in memory so they never consume OPFS SAH pool slots.
  db.exec('PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = ON; PRAGMA cache_size = -16384')
}

/**
 * Opens a persistent SQLite database on OPFS via `opfs-sahpool`.
 *
 * @param sqlite3 - Initialized `@sqlite.org/sqlite-wasm` runtime.
 * @param target - OPFS SAH pool target options.
 * @returns Open persistent {@link SqlEngine}.
 */
export async function openOnOpfs(sqlite3: Sqlite3Static, target: OpfsTarget): Promise<SqlEngine> {
  const pool = await installPool(sqlite3, target)
  try {
    const db = new pool.OpfsSAHPoolDb('/main.sqlite3')
    tune(db)
    return wrap(sqlite3, db, target, pool)
  } catch (error) {
    try {
      pool.pauseVfs()
    } catch (_error) {
      // Pool will be reclaimed when the worker exits.
    }
    throw error
  }
}

/**
 * Opens an ephemeral in-memory SQLite database.
 *
 * @param sqlite3 - Initialized `@sqlite.org/sqlite-wasm` runtime.
 * @returns Open non-persistent {@link SqlEngine}.
 */
export function openInMemory(sqlite3: Sqlite3Static): SqlEngine {
  const db = new sqlite3.oo1.DB(':memory:', 'c')
  tune(db)
  return wrap(sqlite3, db, null, null)
}
