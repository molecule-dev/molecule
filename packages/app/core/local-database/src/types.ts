/**
 * Provider-neutral types for an on-device SQL database.
 *
 * No vendor type, browser API name, or SQLite-specific symbol appears here so
 * providers (WebAssembly SQLite, native Capacitor / React Native SQLite, or
 * an in-memory test fake) can be swapped freely without changing application code.
 *
 * @module
 */

/** A value SQL can store or return. Integers outside ±2^53 are unsupported. */
export type SqlValue = string | number | null | Uint8Array

/**
 * Parameters of a single statement: positional (`?`), or named where each key
 * carries its prefix exactly as written in the SQL (`{ ':id': 1 }`, `{ $id: 1 }`).
 */
export type SqlParams = readonly SqlValue[] | Readonly<Record<string, SqlValue>>

/** A result row keyed by column name. */
export type SqlRow = Record<string, SqlValue>

/** Summary returned by a statement that produces no rows. */
export interface SqlRunResult {
  /** Number of rows inserted, updated, or deleted. */
  changes: number
  /** Rowid of the last insert on the connection. */
  lastInsertRowId: number
}

/** Statement execution contract shared by a database handle and a transaction. */
export interface SqlExecutor {
  /**
   * Runs SQL that returns no rows. Several statements separated by `;` are
   * allowed only when no parameters are given.
   *
   * @param sql - SQL statement(s) to run.
   * @param params - Optional positional or named bind parameters.
   * @returns Change count and last insert rowid.
   */
  exec(sql: string, params?: SqlParams): Promise<SqlRunResult>

  /**
   * Runs one statement once per parameter set, prepared a single time. Outside
   * an explicit transaction the whole call is atomic.
   *
   * @param sql - Parameterized SQL statement.
   * @param paramSets - Positional parameter arrays to execute in order.
   * @returns Combined change count and last insert rowid.
   */
  execMany(sql: string, paramSets: readonly (readonly SqlValue[])[]): Promise<SqlRunResult>

  /**
   * Runs one statement and returns all resulting rows.
   *
   * @param sql - SQL query to execute.
   * @param params - Optional positional or named bind parameters.
   * @returns Array of typed row objects.
   */
  query<T extends object = SqlRow>(sql: string, params?: SqlParams): Promise<T[]>
}

/** Storage backend backing a local database. */
export type LocalDatabaseBackend = 'opfs' | 'indexeddb' | 'memory' | 'native'

/** Record of one backend tried during capability detection. */
export interface BackendAttempt {
  /** Backend that was attempted, or `'none'` if none could run. */
  backend: LocalDatabaseBackend | 'none'
  /** Whether the backend opened and passed its write/read-back check. */
  ok: boolean
  /** Elapsed attempt time in milliseconds. */
  ms: number
  /** Failure description (`name: message`), when `ok` is `false`. */
  error?: string
}

/** Runtime details of an open local database. */
export interface LocalDatabaseInfo {
  /** Logical database name passed to `open()`. */
  name: string
  /** Active storage backend. */
  backend: LocalDatabaseBackend
  /**
   * Whether stored data survives page/app restart. When `false`, callers must
   * stay online-only rather than pretending to work offline.
   */
  persistent: boolean
  /** Human-readable engine description (e.g. `"sqlite-wasm 3.55.0 (opfs-sahpool)"`). */
  engine: string
  /** Whether full-text search (FTS5) is available on the running engine. */
  fts5: boolean
  /** Current schema version (`PRAGMA user_version`) after migrations. */
  schemaVersion: number
  /** Whether this context holds the connection or forwards statements to the owner. */
  role: 'owner' | 'follower'
  /** Every backend attempted in order, with the active backend last. */
  attempts: BackendAttempt[]
  /**
   * Earlier lower-priority backends still holding data for this name when the
   * provider was configured with `supersede: false`.
   */
  supersededBackends?: LocalDatabaseBackend[]
}

/** Lifecycle event emitted by an open {@link LocalDatabase}. */
export type LocalDatabaseEvent =
  { type: 'owner-changed'; role: 'owner' | 'follower' } | { type: 'destroyed' }

/** One declarative SQL schema migration step. */
export interface LocalDbMigration {
  /** Positive integer version; steps run in ascending order. */
  version: number
  /** Human-readable step name for logs and error messages. */
  name: string
  /** SQL statements applied atomically with the `PRAGMA user_version` bump. */
  statements: readonly string[]
}

/** Handle to an open on-device SQL database. */
export interface LocalDatabase extends SqlExecutor {
  /** Logical name this database was opened with. */
  readonly name: string

  /**
   * Runs `fn` inside one write transaction: commits when `fn` resolves and
   * rolls back when it rejects. Statements from other callers or pages wait
   * until the transaction ends. Always use the `tx` executor passed to `fn`
   * rather than the outer database handle.
   *
   * @param fn - Async callback receiving the transaction-scoped executor.
   * @returns Value resolved by `fn`.
   */
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>

  /**
   * Returns current backend, engine, schema version, role, and probe attempts.
   *
   * @returns Current {@link LocalDatabaseInfo}.
   */
  info(): Promise<LocalDatabaseInfo>

  /**
   * Subscribes to database lifecycle events (`owner-changed`, `destroyed`).
   *
   * @param listener - Callback invoked for each event.
   * @returns Unsubscribe function.
   */
  subscribe(listener: (event: LocalDatabaseEvent) => void): () => void

  /** Releases this handle without deleting stored data. */
  close(): Promise<void>

  /** Deletes the database, closes every handle across pages, and emits `destroyed`. */
  destroy(): Promise<void>
}

/** Options accepted by {@link LocalDatabaseProvider.open}. */
export interface OpenLocalDatabaseOptions {
  /** Logical database name (e.g. the signed-in user id so accounts never share files). */
  name: string
  /** Optional ordered SQL migrations applied before `open()` resolves. */
  migrations?: readonly LocalDbMigration[]
}

/**
 * Origin-level storage usage and quota estimate.
 *
 * `quota` is a hint only: browsers intentionally pad or cap reported quota to
 * mitigate fingerprinting. Applications should write and handle `quota-exceeded`
 * errors rather than pre-checking remaining bytes.
 */
export interface LocalStorageEstimate {
  /** Whether the runtime reports storage estimates. */
  supported: boolean
  /** Estimated bytes currently used across origin storage. */
  usage?: number
  /** Estimated quota hint in bytes. */
  quota?: number
  /** Whether the runtime has granted persistent storage protection. */
  persisted?: boolean
}

/** Bond interface implemented by on-device SQL database providers. */
export interface LocalDatabaseProvider {
  /**
   * Opens (or joins) the named database, applying `migrations` before resolving.
   * With no `migrations`, the database is opened as it is.
   *
   * @param options - Database name and optional migrations.
   * @returns Open {@link LocalDatabase} handle.
   */
  open(options: OpenLocalDatabaseOptions): Promise<LocalDatabase>

  /**
   * Deletes the named database whether or not it is currently open, closing
   * active handles across pages and clearing remnants from fallback backends.
   *
   * @param name - Logical database name to remove.
   */
  destroy(name: string): Promise<void>

  /**
   * Optional origin-level storage usage and quota estimate (hint only).
   *
   * @returns Storage estimate or `{ supported: false }`.
   */
  estimate?(): Promise<LocalStorageEstimate>

  /**
   * Optional request for persistent storage protection. Call only from a user
   * gesture because some browsers show a permission prompt.
   *
   * @returns Whether persistence APIs are supported and whether persistence was granted.
   */
  requestPersistence?(): Promise<{ supported: boolean; persisted: boolean }>
}
