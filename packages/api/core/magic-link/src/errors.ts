/**
 * Typed error thrown by magic-link providers.
 *
 * @module
 */

import type { MagicLinkErrorCode } from './types.js'

/** HTTP status each error code maps to. */
const STATUS_BY_CODE: Record<MagicLinkErrorCode, number> = {
  invalid_email: 400,
  invalid_redirect: 400,
  invalid_ttl: 400,
  invalid_input: 400,
}

/**
 * Error thrown by magic-link providers for bad input. It is a "tagged error"
 * (`statusCode` + `errorKey`), so `@molecule/api-resource`'s `respondError()`
 * answers `400` instead of a generic `500`. The message is safe to show.
 */
export class MagicLinkError extends Error {
  /** Machine-readable error code. */
  readonly code: MagicLinkErrorCode

  /** HTTP status for API route handlers. */
  readonly statusCode: number

  /** i18n-style key the client maps to a localized message (`magicLink.error.<code>`). */
  readonly errorKey: string

  /**
   * Creates a magic-link error.
   *
   * @param code - Machine-readable error code.
   * @param message - Human-readable message, safe to show to the caller.
   * @param options - Optional underlying cause.
   * @param options.cause - The error that caused this one.
   */
  constructor(code: MagicLinkErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'MagicLinkError'
    this.code = code
    this.statusCode = STATUS_BY_CODE[code]
    this.errorKey = `magicLink.error.${code}`
  }
}

/**
 * Checks whether a caught value is a {@link MagicLinkError}, optionally of one code.
 *
 * @param error - The caught value.
 * @param code - Only match errors with this code.
 * @returns `true` when `error` is a `MagicLinkError` (with `code`, when given).
 */
export const isMagicLinkError = (
  error: unknown,
  code?: MagicLinkErrorCode,
): error is MagicLinkError => {
  return error instanceof MagicLinkError && (code === undefined || error.code === code)
}
