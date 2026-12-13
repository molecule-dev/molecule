/**
 * Opens the app's configured SQLite database (`SQLITE_PATH`) for the migrator and the default
 * pool.
 *
 * @module
 */

import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

import Database from 'better-sqlite3'

/** The database file the migrator and the default pool open: `SQLITE_PATH`, or `./data/app.db`. */
export const configuredDatabasePath = (): string => process.env.SQLITE_PATH ?? './data/app.db'

/** Whether `path` names a database private to the connection that opens it (`:memory:`, `''`). */
export const isPrivateDatabasePath = (path: string): boolean => path === ':memory:' || path === ''

/**
 * The process's in-memory app database. SQLite gives every connection to `:memory:` an empty
 * database of its own, so with `SQLITE_PATH=:memory:` the migrations and the server's pool used to
 * see two databases: the server answered "no such table" right after "Migrations complete".
 */
let inMemory: Database.Database | null = null

/** An open app database and how its opener lets go of it. */
export interface OpenedDatabase {
  db: Database.Database
  /** Closes a file database; an in-memory one stays open for the next opener (see `closeDatabase`). */
  release: () => void
  /** Closes the database, an in-memory one included: its contents are gone afterwards. */
  closeDatabase: () => void
}

/**
 * Apply safe connection defaults so migrations and pools enforce identical SQLite semantics.
 *
 * @param db - The opened better-sqlite3 database handle.
 * @param isPrivate - Whether the database is `:memory:` or private temporary storage.
 */
function applyDefaultPragmas(db: Database.Database, isPrivate: boolean): void {
  if (typeof db.pragma !== 'function') return
  db.pragma('busy_timeout = 5000')
  if (!isPrivate) db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
}

/**
 * Opens the database at `path`, creating a file's parent directory. An in-memory `path` read from
 * `SQLITE_PATH` is one database for the whole process, shared by every caller, until one of them
 * calls `closeDatabase()`; any other path gets its own connection.
 *
 * @param path - The database path.
 * @param fromEnvironment - Whether `path` is the app's configured database (`SQLITE_PATH`) rather
 *   than one a caller named itself. Only the configured database is shared.
 * @returns The connection, with `release` and `closeDatabase`.
 */
export function openDatabase(path: string, fromEnvironment: boolean): OpenedDatabase {
  if (fromEnvironment && isPrivateDatabasePath(path)) {
    const existed = inMemory !== null
    const db = (inMemory ??= new Database(path))
    if (!existed) applyDefaultPragmas(db, true)
    return {
      db,
      release: () => {},
      closeDatabase: () => {
        if (inMemory === db) inMemory = null
        if (db.open) db.close()
      },
    }
  }
  const isPrivate = isPrivateDatabasePath(path)
  if (!isPrivate) {
    const dir = dirname(path)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const db = new Database(path)
  if (!isPrivate && process.platform !== 'win32') {
    try {
      chmodSync(path, 0o600)
    } catch (_error) {
      // Best-effort: restricted/read-only filesystems may disallow chmod.
    }
  }
  applyDefaultPragmas(db, isPrivate)
  const close = (): void => {
    db.close()
  }
  return { db, release: close, closeDatabase: close }
}
