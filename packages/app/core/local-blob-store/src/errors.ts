/**
 * Typed errors for `@molecule/app-local-blob-store`. Kept independent of
 * `@molecule/app-local-database` so apps can wire either core alone.
 *
 * @module
 */

/** Normalized error codes emitted by local blob store providers. */
export type LocalBlobErrorCode = 'quota-exceeded' | 'unavailable' | 'closed' | 'invalid' | 'unknown'

/** Serializable form of {@link LocalBlobError} for crossing worker boundaries. */
export interface WireBlobError {
  code: LocalBlobErrorCode
  message: string
}

/** Typed error thrown by local blob store operations. */
export class LocalBlobError extends Error {
  /** Normalized error classification. */
  readonly code: LocalBlobErrorCode

  /**
   * Creates a typed local blob store error.
   *
   * @param code - Normalized error code.
   * @param message - Human-readable description.
   * @param options - Optional underlying cause.
   */
  constructor(code: LocalBlobErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'LocalBlobError'
    this.code = code
  }
}

const describe = (error: unknown): string => {
  if (error instanceof LocalBlobError) return error.message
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
export function isBlobQuotaError(error: unknown): boolean {
  if (error instanceof LocalBlobError) return error.code === 'quota-exceeded'
  return nameOf(error) === 'QuotaExceededError' || nameOf(error) === 'NS_ERROR_DOM_QUOTA_REACHED'
}

/**
 * Normalizes any thrown value into a {@link LocalBlobError}.
 *
 * @param error - Unknown thrown value.
 * @returns A {@link LocalBlobError} instance.
 */
export function toLocalBlobError(error: unknown): LocalBlobError {
  if (error instanceof LocalBlobError) return error
  if (isBlobQuotaError(error)) {
    return new LocalBlobError('quota-exceeded', describe(error), { cause: error })
  }
  return new LocalBlobError('unknown', describe(error), { cause: error })
}

/**
 * Serializes an error into a plain object safe for `postMessage`.
 *
 * @param error - Error or unknown thrown value.
 * @returns Plain {@link WireBlobError} payload.
 */
export function toBlobWire(error: unknown): WireBlobError {
  const known = toLocalBlobError(error)
  return { code: known.code, message: known.message }
}

/**
 * Reconstructs a {@link LocalBlobError} from a {@link WireBlobError}.
 *
 * @param wire - Serialized wire error payload.
 * @returns Reconstructed {@link LocalBlobError}.
 */
export function fromBlobWire(wire: WireBlobError): LocalBlobError {
  return new LocalBlobError(wire.code, wire.message)
}

/**
 * Formats an unknown error as `name: message` for diagnostics and probe attempts.
 *
 * @param error - Unknown thrown value.
 * @returns Concise error description.
 */
export const describeBlobError = describe
