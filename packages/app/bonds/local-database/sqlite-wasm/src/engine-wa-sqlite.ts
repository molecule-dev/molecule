/**
 * SQLite engine built on `@journeyapps/wa-sqlite`'s Asyncify build with
 * `IDBBatchAtomicVFS`: the persistent fallback backend when OPFS is missing or
 * blocked by the browser.
 *
 * @module
 */

import {
  LocalDbError,
  type SqlParams,
  type SqlValue,
  toLocalDbError,
} from '@molecule/app-local-database'

import type { SqlEngine } from './engine.js'
import type { QueryResult, RunResult } from './protocol.js'

const SQLITE_ROW = 100

type Bound = number | string | Uint8Array | number[] | bigint | null

/** Narrowed surface of `@journeyapps/wa-sqlite`'s `SQLiteAPI` used by this engine. */
export interface WaSqliteApi {
  libversion(): string
  open_v2(name: string, flags?: number, vfs?: string): Promise<number>
  close(db: number): Promise<number>
  statements(db: number, sql: string): AsyncIterable<number>
  bind_collection(statement: number, bindings: Bound[] | Record<string, Bound>): number
  column_names(statement: number): string[]
  step(statement: number): Promise<number>
  reset(statement: number): Promise<number>
  row(statement: number): unknown[]
  last_insert_id(db: number): number
}

/** IndexedDB VFS lifecycle hooks supplied to {@link openOnWaSqlite}. */
export interface WaSqliteStorage {
  /** Registered VFS name (also the IndexedDB database name). */
  vfs: string
  /** Closes the VFS's IndexedDB connection. */
  closeVfs: () => Promise<void>
  /** Deletes the backing IndexedDB database. */
  remove: () => Promise<void>
}

const errorCode = (error: unknown): number | undefined =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number'
    ? error.code
    : undefined

/** Copies row values out of transient WASM memory views before the next step overwrites them. */
const own = (value: unknown): SqlValue => {
  if (value instanceof Uint8Array) return value.slice()
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' || typeof value === 'number') return value
  return null
}

/**
 * Opens a persistent SQLite database backed by `wa-sqlite` + `IDBBatchAtomicVFS`.
 *
 * @param sqlite3 - Initialized wa-sqlite API instance.
 * @param storage - Registered VFS handle and cleanup callbacks.
 * @returns Open persistent {@link SqlEngine}.
 */
export async function openOnWaSqlite(
  sqlite3: WaSqliteApi,
  storage: WaSqliteStorage,
): Promise<SqlEngine> {
  const db = await sqlite3.open_v2('main.sqlite3', undefined, storage.vfs)
  let open = true

  const need = (): void => {
    if (!open) throw new LocalDbError('closed', 'The local database is closed.')
  }

  const each = async (sql: string, visit: (statement: number) => Promise<void>): Promise<void> => {
    need()
    try {
      for await (const statement of sqlite3.statements(db, sql)) await visit(statement)
    } catch (error) {
      throw toLocalDbError(error, errorCode(error))
    }
  }

  /** `sqlite3_changes` retains prior counts across no-op statements; track deltas with `total_changes()`. */
  const total = async (): Promise<number> => {
    let value = 0
    for await (const statement of sqlite3.statements(db, 'SELECT total_changes()')) {
      while ((await sqlite3.step(statement)) === SQLITE_ROW) {
        value = Number(sqlite3.row(statement)[0] ?? 0)
      }
    }
    return value
  }

  const done = async (before: number): Promise<RunResult> => ({
    changes: (await total()) - before,
    lastInsertRowId: sqlite3.last_insert_id(db),
  })

  const engine: SqlEngine = {
    backend: 'indexeddb',
    persistent: true,
    label: `wa-sqlite ${sqlite3.libversion()} (IDBBatchAtomicVFS)`,
    async exec(sql, params) {
      need()
      const before = await total()
      await each(sql, async (statement) => {
        if (params !== undefined) {
          sqlite3.bind_collection(statement, params as Bound[] | Record<string, Bound>)
        }
        while ((await sqlite3.step(statement)) === SQLITE_ROW) {
          // Drain statements that yield rows (such as PRAGMAs or RETURNING).
        }
      })
      return done(before)
    },
    async execMany(sql, sets) {
      need()
      const before = await total()
      await each(sql, async (statement) => {
        for (const set of sets) {
          await sqlite3.reset(statement)
          if (set.length > 0) sqlite3.bind_collection(statement, set as Bound[])
          while ((await sqlite3.step(statement)) === SQLITE_ROW) {
            // Drain any returned rows.
          }
        }
      })
      return done(before)
    },
    async query(sql, params: SqlParams | undefined): Promise<QueryResult> {
      need()
      let columns: string[] = []
      const rows: SqlValue[][] = []
      await each(sql, async (statement) => {
        if (params !== undefined) {
          sqlite3.bind_collection(statement, params as Bound[] | Record<string, Bound>)
        }
        columns = sqlite3.column_names(statement)
        while ((await sqlite3.step(statement)) === SQLITE_ROW) {
          rows.push(sqlite3.row(statement).map(own))
        }
      })
      return { columns, rows }
    },
    async close() {
      if (!open) return
      open = false
      await sqlite3.close(db)
      await storage.closeVfs()
    },
    async destroy() {
      await engine.close()
      await storage.remove()
    },
  }

  // Keep the journal in a 16 MiB page cache so `IDBBatchAtomicVFS` commits transactions atomically.
  await engine.exec(
    'PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = ON; PRAGMA cache_size = -16384',
  )
  return engine
}
