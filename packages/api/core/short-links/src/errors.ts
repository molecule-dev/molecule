/**
 * Typed error thrown by short-links providers.
 *
 * @module
 */

import type { ShortLinkErrorCode } from './types.js'

/** HTTP status each error code maps to. */
const STATUS_BY_CODE: Record<ShortLinkErrorCode, number> = {
  invalid_target_url: 400,
  invalid_code: 400,
  reserved_code: 400,
  invalid_input: 400,
  code_taken: 409,
  not_found: 404,
}

/**
 * Error thrown by short-links providers for bad input, a taken code or an
 * unknown link. It is a "tagged error" (`statusCode` + `errorKey`), so
 * `@molecule/api-resource`'s `respondError()` answers with its real status
 * (400 / 404 / 409) instead of a generic 500.
 */
export class ShortLinkError extends Error {
  /** Machine-readable error code. */
  readonly code: ShortLinkErrorCode

  /** HTTP status for API route handlers. */
  readonly statusCode: number

  /** i18n-style key the client maps to a localized message (`shortLinks.error.<code>`). */
  readonly errorKey: string

  /**
   * Creates a short-link error.
   *
   * @param code - Machine-readable error code.
   * @param message - Human-readable message, safe to show to the caller.
   * @param options - Optional underlying cause.
   * @param options.cause - The error that caused this one.
   */
  constructor(code: ShortLinkErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ShortLinkError'
    this.code = code
    this.statusCode = STATUS_BY_CODE[code]
    this.errorKey = `shortLinks.error.${code}`
  }
}

/**
 * Checks whether a caught value is a {@link ShortLinkError}, optionally of one code.
 *
 * @param error - The caught value.
 * @param code - Only match errors with this code.
 * @returns `true` when `error` is a `ShortLinkError` (with `code`, when given).
 */
export const isShortLinkError = (
  error: unknown,
  code?: ShortLinkErrorCode,
): error is ShortLinkError => {
  return error instanceof ShortLinkError && (code === undefined || error.code === code)
}
