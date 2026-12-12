/**
 * Wire protocol exchanged between pages and the dedicated database worker.
 *
 * @module
 */

import type {
  BackendAttempt,
  LocalDatabaseBackend,
  LocalDbMigration,
  SqlParams,
  SqlValue,
  WireError,
} from '@molecule/app-local-database'

/** Backends implemented by `@molecule/app-local-database-sqlite-wasm`. */
export type WebDatabaseBackend = 'opfs' | 'indexeddb' | 'memory'

/**
 * Test-only failure switches exposed exclusively via
 * `@molecule/app-local-database-sqlite-wasm/testing` to exercise real backend
 * fallback paths in automated tests.
 */
export interface Simulate {
  /** Makes `navigator.storage.getDirectory()` reject with `SecurityError`. */
  opfsBlocked?: boolean
  /** Makes `indexedDB.open()` throw `SecurityError`. */
  indexedDbBlocked?: boolean
}

/** Initial handshake sent by the owning page to its dedicated worker. */
export interface InitMessage {
  t: 'init'
  namespace: string
  name: string
  /** Unique id of the page that owns this worker. */
  owner: string
  backend: WebDatabaseBackend
  migrations: LocalDbMigration[]
  /** When `true` and OPFS opens, removes any stale IndexedDB copy. */
  supersede: boolean
  simulate?: Simulate
}

/** Database metadata known inside the worker; the page appends `role`. */
export interface HostInfo {
  name: string
  backend: LocalDatabaseBackend
  persistent: boolean
  engine: string
  fts5: boolean
  schemaVersion: number
  attempts: BackendAttempt[]
  supersededBackends?: LocalDatabaseBackend[]
}

/** Worker reply to {@link InitMessage}. */
export type InitReply =
  { t: 'init'; ok: true; info: HostInfo } | { t: 'init'; ok: false; error: WireError }

/** Operation payload sent inside a {@link Request}. */
export type Op =
  | { op: 'exec'; sql: string; params?: SqlParams; tx?: number }
  | { op: 'execMany'; sql: string; sets: readonly (readonly SqlValue[])[]; tx?: number }
  | { op: 'query'; sql: string; params?: SqlParams; tx?: number }
  | { op: 'begin' }
  | { op: 'commit'; tx: number }
  | { op: 'rollback'; tx: number }
  | { op: 'info' }
  | { op: 'destroy' }

/** Correlated request envelope sent to the worker host. */
export type Request = { t: 'req'; id: number } & Op

/** Summary returned by an `exec` or `execMany` operation. */
export interface RunResult {
  changes: number
  lastInsertRowId: number
}

/** Columnar query result returned by a `query` operation. */
export interface QueryResult {
  columns: string[]
  rows: SqlValue[][]
}

/** Union of all operation result payloads. */
export type Result = RunResult | QueryResult | HostInfo | { tx: number } | null

/** Correlated response envelope sent back from the worker host. */
export type Response =
  | { t: 'res'; id: number; ok: true; result: Result }
  | { t: 'res'; id: number; ok: false; error: WireError }

/** Messages sent from the owning page to its dedicated worker. */
export type ToWorker =
  | InitMessage
  | Request
  | { t: 'attach'; client: string }
  | { t: 'attempts'; attempts: BackendAttempt[] }
  | { t: 'shutdown' }

/** Messages sent from the dedicated worker to its owning page or a follower page. */
export type FromWorker =
  InitReply | Response | { t: 'attached'; owner: string } | { t: 'destroyed' } | { t: 'shutdown' }

/** Messages broadcast between pages on the shared control channel. */
export type ControlMessage =
  | { t: 'who' }
  | { t: 'owner'; id: string }
  | { t: 'join'; to: string; client: string }
  | { t: 'destroyed'; owner: string }

export type { BackendAttempt }
