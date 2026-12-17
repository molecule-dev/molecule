/**
 * Type definitions for the Turso (libSQL) database provider: the provider's
 * configuration, its query result, and the subset of the Hrana v2 HTTP
 * protocol it speaks.
 *
 * @module
 */

import type { QueryResult } from '@molecule/api-database'

/**
 * Configuration for the Turso provider. Every field is optional: anything left
 * out is read from the environment on each request (never at import time), so a
 * secrets bond that resolves values into `process.env` after this module loads
 * is honoured on the next query.
 */
export interface TursoConfig {
  /**
   * The database URL, as `turso db show <name> --url` prints it
   * (`libsql://my-db-my-org.turso.io`). `libsql://`, `wss://` and `https://`
   * all reach the HTTP endpoint over TLS; `ws://`/`http://` (or `?tls=0`) use
   * plain HTTP, which is what a local `turso dev` server speaks.
   * Defaults to `TURSO_DATABASE_URL`.
   */
  url?: string

  /**
   * The database auth token (`turso db tokens create <name>`). Sent as
   * `Authorization: Bearer <token>`. Defaults to `TURSO_AUTH_TOKEN`. Not needed
   * for a loopback server (`turso dev`), which accepts unauthenticated requests.
   */
  authToken?: string

  /**
   * HTTP base URL that replaces the one derived from `url` — a proxy in front of
   * Turso, or a local `turso dev` server. Defaults to `TURSO_BASE_URL`. When set,
   * `url` / `TURSO_DATABASE_URL` is not needed.
   */
  baseUrl?: string

  /**
   * Whether every stream opens with `PRAGMA foreign_keys = ON` (default `true`).
   * SQLite's foreign-key enforcement is per connection and off by default, and
   * each Hrana stream is its own connection, so the pragma rides in the same
   * request as the stream's first statement (no extra round trip).
   */
  foreignKeys?: boolean

  /**
   * How long one HTTP request may take before it is aborted, in milliseconds
   * (default `30_000`).
   */
  timeoutMs?: number
}

/**
 * The result of a statement run through the Turso pool: the core
 * `QueryResult` plus the rowid SQLite assigned to the last inserted row.
 */
export interface TursoQueryResult<T = Record<string, unknown>> extends QueryResult<T> {
  /**
   * The rowid of the last row inserted on this stream (`null` when the server
   * reports none). A number when it fits in a JavaScript number, otherwise its
   * exact decimal string.
   */
  lastInsertRowid: number | string | null
}

/**
 * A SQLite value as the Hrana JSON encoding carries it. Integers travel as
 * decimal strings so 64-bit values survive JSON; blobs travel as base64.
 */
export type HranaValue =
  | { type: 'null' }
  | { type: 'integer'; value: string }
  | { type: 'float'; value: number }
  | { type: 'text'; value: string }
  | { type: 'blob'; base64: string }

/**
 * One SQL statement with positional arguments (Hrana `Stmt`).
 */
export interface HranaStmt {
  /** The SQL text (one statement). */
  sql: string
  /** Positional arguments for the statement's `?` parameters. */
  args: HranaValue[]
  /** Whether the server should return result rows. */
  want_rows: boolean
}

/**
 * The stream requests this bond sends inside a pipeline.
 */
export type HranaStreamRequest = { type: 'execute'; stmt: HranaStmt } | { type: 'close' }

/**
 * The body of `POST /v2/pipeline`.
 */
export interface HranaPipelineRequest {
  /** The stream's current baton, or `null` to open a new stream. */
  baton: string | null
  /** The requests to run on the stream, in order. */
  requests: HranaStreamRequest[]
}

/**
 * A result column descriptor (Hrana `Col`).
 */
export interface HranaCol {
  /** The column name, or `null` when SQLite reports none. */
  name: string | null
  /** The column's declared type (`BOOLEAN`, `JSON`, `TEXT`, …), when available. */
  decltype: string | null
}

/**
 * The result of one executed statement (Hrana `StmtResult`).
 */
export interface HranaStmtResult {
  /** The result columns. */
  cols: HranaCol[]
  /** The result rows, each one value per column. */
  rows: HranaValue[][]
  /** Rows changed by an INSERT, UPDATE or DELETE. */
  affected_row_count: number
  /** The last inserted rowid as a decimal string, or `null`. */
  last_insert_rowid: string | null
}

/**
 * An error the server reports for one request, or in an HTTP error body
 * (Hrana `Error`).
 */
export interface HranaError {
  /** Human-readable description. */
  message: string
  /** Machine-readable code (`SQLITE_CONSTRAINT`, `SQL_PARSE_ERROR`, `STREAM_EXPIRED`, …). */
  code?: string | null
}

/**
 * One entry of the pipeline response's `results` array.
 */
export type HranaStreamResult =
  | { type: 'ok'; response: { type: 'execute'; result: HranaStmtResult } | { type: 'close' } }
  | { type: 'error'; error: HranaError }

/**
 * The body `POST /v2/pipeline` answers with.
 */
export interface HranaPipelineResponse {
  /** The baton for the stream's next request, or `null` once the stream is closed. */
  baton: string | null
  /** A URL the stream's next requests must go to (sticky routing), or `null`. */
  base_url: string | null
  /** One result per request, in request order. */
  results: HranaStreamResult[]
}
