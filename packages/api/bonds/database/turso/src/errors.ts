/**
 * The errors the Turso provider throws, and the mapping from libSQL's error
 * codes to the extended SQLite codes callers already test for.
 *
 * None of these classes carries `statusCode` / `errorKey`: a Turso status
 * describes the API's request to Turso (a 401 is a bad token), not the caller's
 * request to the app, so the API middleware must answer with its generic 500
 * rather than echo it.
 *
 * @module
 */

import type { HranaError } from './types.js'

/** How much of a failing statement an error message carries (whitespace-collapsed). */
const STATEMENT_IN_MESSAGE_CAP = 200

/**
 * The parsed body of a non-2xx pipeline response. The Hrana spec says it is an
 * `Error` structure (`{ message, code }`), but proxies in front of the server
 * answer with `{ error }` objects, plain text or HTML, so every field is optional.
 */
export interface TursoErrorBody {
  /** The error message, when the body carried one. */
  message?: string
  /** The machine-readable code, when the body carried one. */
  code?: string
  /** The `error` field some gateways use instead of `message`. */
  error?: string
}

/**
 * A non-2xx response from the Turso pipeline endpoint (`POST /v2/pipeline`).
 *
 * `status` is the HTTP status, `code` the machine-readable code from the body
 * when it carried one, and `body` the parsed body. Per the Hrana spec an HTTP
 * error also ends the stream the request was sent on, so an open transaction is
 * gone after this error.
 */
export class TursoApiError extends Error {
  /** HTTP status of the Turso response. */
  readonly status: number
  /** The machine-readable code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: TursoErrorBody | undefined

  /**
   * Builds the error from a non-2xx Turso response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was JSON.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   */
  constructor(status: number, body: TursoErrorBody | undefined, rawBody: string) {
    const detail =
      body?.message ?? body?.error ?? (rawBody.trim().slice(0, 300) || 'no response body')
    super(`Turso API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'TursoApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}

/**
 * A pipeline request that failed before any response arrived: DNS, TLS, a
 * refused connection, or the request timeout. The original failure is `cause`.
 */
export class TursoNetworkError extends Error {
  /**
   * Builds the error from the failure `fetch` rejected with.
   * @param host - The host the request was sent to (never the token or the full URL).
   * @param cause - What `fetch` rejected with.
   */
  constructor(host: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(`Turso request to ${host} failed before a response arrived: ${reason}`, { cause })
    this.name = 'TursoNetworkError'
  }
}

/**
 * A 2xx pipeline response whose body is not the Hrana shape this bond expects
 * (not JSON, missing `results`, a result count that does not match the request,
 * an unknown value type). Usually a proxy or the wrong URL answering.
 */
export class TursoProtocolError extends Error {
  /** Always `HRANA_PROTOCOL_ERROR`. */
  readonly code = 'HRANA_PROTOCOL_ERROR'

  /**
   * Builds the error.
   * @param detail - What was wrong with the response.
   */
  constructor(detail: string) {
    super(`Turso returned a response this client cannot read: ${detail}`)
    this.name = 'TursoProtocolError'
  }
}

/**
 * A statement the database rejected (a constraint, a syntax error, a missing
 * table). The transaction it ran in, if any, stays open — exactly as in SQLite.
 *
 * `code` is the extended SQLite code when it can be known
 * (`SQLITE_CONSTRAINT_UNIQUE`, `SQLITE_CONSTRAINT_NOTNULL`, …) — the same codes
 * the sqlite bond's errors carry, so `error.code === 'SQLITE_CONSTRAINT_UNIQUE'`
 * works unchanged on Turso. `hranaCode` is the code the server sent. The message
 * names the statement (whitespace-collapsed) and `sql` carries it whole; the
 * bound VALUES are in neither, because they hold whatever the caller was storing.
 */
export class TursoSqlError extends Error {
  /** The extended SQLite code when known, otherwise the server's code. */
  readonly code: string | undefined
  /** The code exactly as the server sent it. */
  readonly hranaCode: string | undefined
  /** The statement that failed, as the server received it. */
  readonly sql: string

  /**
   * Builds the error from the server's per-request error.
   * @param error - The Hrana error the server returned for the statement.
   * @param sql - The statement as sent (after placeholder conversion).
   */
  constructor(error: HranaError, sql: string) {
    const oneLine = sql.replace(/\s+/g, ' ').trim().slice(0, STATEMENT_IN_MESSAGE_CAP)
    super(`${error.message} — in: ${oneLine}`)
    this.name = 'TursoSqlError'
    this.hranaCode = error.code ?? undefined
    this.code = toSqliteErrorCode(this.hranaCode, error.message)
    this.sql = sql
  }
}

/** Message patterns that name an extended SQLite constraint code. */
const CONSTRAINT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/UNIQUE constraint failed/i, 'SQLITE_CONSTRAINT_UNIQUE'],
  [/PRIMARY KEY must be unique/i, 'SQLITE_CONSTRAINT_PRIMARYKEY'],
  [/NOT NULL constraint failed/i, 'SQLITE_CONSTRAINT_NOTNULL'],
  [/FOREIGN KEY constraint failed/i, 'SQLITE_CONSTRAINT_FOREIGNKEY'],
  [/CHECK constraint failed/i, 'SQLITE_CONSTRAINT_CHECK'],
]

/** Codes that say "something failed" without saying which extended code it was. */
const UNSPECIFIC_CODES = new Set([undefined, 'SQLITE_UNKNOWN', 'UNKNOWN'])

/**
 * Maps a libSQL error to the SQLite code callers test for.
 *
 * libSQL's server reports only SQLite's PRIMARY result code (`SQLITE_CONSTRAINT`)
 * and puts the specifics in the message (`SQLite error: UNIQUE constraint failed:
 * users.email`). Code that detects a duplicate on the other SQLite bonds checks
 * the EXTENDED code (`SQLITE_CONSTRAINT_UNIQUE`), so without this mapping a
 * duplicate insert on Turso would surface as an unexpected 500 instead of the
 * conflict the caller handles. SQLite words a primary-key clash exactly like any
 * other (`UNIQUE constraint failed: t.id`), so it maps to `SQLITE_CONSTRAINT_UNIQUE`
 * — the code every duplicate check accepts. An already-extended code passes
 * through, and a code with nothing to refine (`SQLITE_BUSY`, `SQL_PARSE_ERROR`)
 * is returned as is.
 *
 * @param code - The code the server sent, if any.
 * @param message - The server's error message.
 * @returns The extended SQLite code when the message names one, else `code`.
 */
export function toSqliteErrorCode(code: string | undefined, message: string): string | undefined {
  if (code !== undefined && /^SQLITE_[A-Z]+_[A-Z0-9_]+$/.test(code)) return code
  if (code === 'SQLITE_CONSTRAINT' || UNSPECIFIC_CODES.has(code)) {
    for (const [pattern, extended] of CONSTRAINT_PATTERNS) {
      if (pattern.test(message)) return extended
    }
  }
  if (
    (code === 'SQLITE_MISMATCH' || UNSPECIFIC_CODES.has(code)) &&
    /datatype mismatch/i.test(message)
  ) {
    return 'SQLITE_MISMATCH'
  }
  return code
}
