/**
 * Internal single-connection SQLite engine interface shared by both the
 * `@sqlite.org/sqlite-wasm` (OPFS / memory) and `@journeyapps/wa-sqlite`
 * (IndexedDB) implementations.
 *
 * @module
 */

import type { LocalDatabaseBackend, SqlParams } from '@molecule/app-local-database'

import type { QueryResult, RunResult } from './protocol.js'

/** Single open SQLite engine connection managed by {@link serveSqlHost}. */
export interface SqlEngine {
  readonly backend: LocalDatabaseBackend
  readonly persistent: boolean
  /** Human-readable library, SQLite version, and VFS description. */
  readonly label: string
  /** Optional list of superseded lower-priority backends left on disk (`supersede: false`). */
  readonly supersededBackends?: LocalDatabaseBackend[]
  exec(sql: string, params?: SqlParams): Promise<RunResult>
  execMany(
    sql: string,
    sets: readonly (readonly (string | number | null | Uint8Array)[])[],
  ): Promise<RunResult>
  query(sql: string, params?: SqlParams): Promise<QueryResult>
  close(): Promise<void>
  destroy(): Promise<void>
}
