/**
 * Typed errors for `@molecule/app-local-database` so callers branch on `code`
 * rather than vendor-specific error strings.
 *
 * @module
 */

/** Normalized error codes emitted by local database providers. */
export type LocalDbErrorCode =
  | 'quota-exceeded'
  | 'sql'
  | 'unavailable'
  | 'closed'
  | 'owner-changed'
  | 'schema-too-new'
  | 'invalid'
  | 'unknown'

/** Serializable form of {@link LocalDbError} for crossing worker or page boundaries. */
export interface WireError {
  code: LocalDbErrorCode
  message: string
  sqliteCode?: number
}

/** Typed error thrown by local database operations. */
export class LocalDbError extends Error {
  /** Normalized error classification. */
  readonly code: LocalDbErrorCode
  /** Engine extended result code when the failure originated in SQLite. */
  readonly sqliteCode?: number

  /**
   * Creates a typed local database error.
   *
   * @param code - Normalized error code.
   * @param message - Human-readable description.
   * @param options - Optional engine result code and underlying cause.
   */
  constructor(
    code: LocalDbErrorCode,
    message: string,
    options?: { sqliteCode?: number; cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'LocalDbError'
    this.code = code
    if (options?.sqliteCode !== undefined) this.sqliteCode = options.sqliteCode
  }
}

const SQLITE_FULL = 13

const describe = (error: unknown): string => {
  if (error instanceof LocalDbError) return error.message
  if (error instanceof Error) {
    return error.name && error.name !== 'Error' ? `${error.name}: ${error.message}` : error.message
  }
  return String(error)
}

const nameOf = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : ''

/**
 * Returns `true` when `error` indicates storage quota exhaustion.
 *
 * @param error - Unknown thrown value.
 * @returns `true` if `error` represents quota exhaustion.
 */
export function isQuotaError(error: unknown): boolean {
  if (error instanceof LocalDbError) return error.code === 'quota-exceeded'
  return nameOf(error) === 'QuotaExceededError' || nameOf(error) === 'NS_ERROR_DOM_QUOTA_REACHED'
}

/**
 * Normalizes any thrown value into a {@link LocalDbError}. When `sqliteCode` is
 * supplied, SQLITE_FULL (primary code 13) maps to `'quota-exceeded'` and other
 * result codes map to `'sql'`.
 *
 * @param error - Unknown thrown value.
 * @param sqliteCode - Optional SQLite primary or extended result code.
 * @returns A {@link LocalDbError} instance.
 */
export function toLocalDbError(error: unknown, sqliteCode?: number): LocalDbError {
  if (error instanceof LocalDbError) return error
  if (isQuotaError(error)) {
    return new LocalDbError('quota-exceeded', describe(error), { cause: error })
  }
  if (sqliteCode !== undefined) {
    const code: LocalDbErrorCode = (sqliteCode & 0xff) === SQLITE_FULL ? 'quota-exceeded' : 'sql'
    return new LocalDbError(code, describe(error), { sqliteCode, cause: error })
  }
  return new LocalDbError('unknown', describe(error), { cause: error })
}

/**
 * Serializes an error into a plain object safe for `postMessage`.
 *
 * @param error - Error or unknown thrown value.
 * @returns Plain {@link WireError} payload.
 */
export function toWire(error: unknown): WireError {
  const known = toLocalDbError(error)
  return {
    code: known.code,
    message: known.message,
    ...(known.sqliteCode === undefined ? {} : { sqliteCode: known.sqliteCode }),
  }
}

/**
 * Reconstructs a {@link LocalDbError} from a {@link WireError} received across a worker boundary.
 *
 * @param wire - Serialized wire error payload.
 * @returns Reconstructed {@link LocalDbError}.
 */
export function fromWire(wire: WireError): LocalDbError {
  return new LocalDbError(
    wire.code,
    wire.message,
    wire.sqliteCode === undefined ? undefined : { sqliteCode: wire.sqliteCode },
  )
}

/**
 * Formats an unknown error as `name: message` for diagnostics and backend probe attempts.
 *
 * @param error - Unknown thrown value.
 * @returns Concise error description.
 */
export const describeError = describe
