/**
 * Typed error thrown by referral providers.
 *
 * @module
 */

import type { ReferralErrorCode } from './types.js'

/** HTTP status each error code maps to. */
const STATUS_BY_CODE: Record<ReferralErrorCode, number> = {
  invalid_input: 400,
  invalid_code: 400,
  code_taken: 409,
  code_not_found: 404,
  code_inactive: 410,
  code_expired: 410,
  code_exhausted: 410,
  self_referral: 400,
  already_attributed: 409,
  attribution_not_found: 404,
  invalid_transition: 409,
}

/**
 * Error thrown by referral providers for bad input, an unusable code, a
 * refused attribution or a refused status change. It is a "tagged error"
 * (`statusCode` + `errorKey`), so `@molecule/api-resource`'s `respondError()`
 * answers with its real status (400 / 404 / 409 / 410) instead of a generic 500.
 */
export class ReferralError extends Error {
  /** Machine-readable error code. */
  readonly code: ReferralErrorCode

  /** HTTP status for API route handlers. */
  readonly statusCode: number

  /** i18n-style key the client maps to a localized message (`referral.error.<code>`). */
  readonly errorKey: string

  /**
   * Creates a referral error.
   *
   * @param code - Machine-readable error code.
   * @param message - Human-readable message, safe to show to the caller.
   * @param options - Optional underlying cause.
   * @param options.cause - The error that caused this one.
   */
  constructor(code: ReferralErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ReferralError'
    this.code = code
    this.statusCode = STATUS_BY_CODE[code]
    this.errorKey = `referral.error.${code}`
  }
}

/**
 * Checks whether a caught value is a {@link ReferralError}, optionally of one code.
 *
 * @param error - The caught value.
 * @param code - Only match errors with this code.
 * @returns `true` when `error` is a `ReferralError` (with `code`, when given).
 */
export const isReferralError = (
  error: unknown,
  code?: ReferralErrorCode,
): error is ReferralError => {
  return error instanceof ReferralError && (code === undefined || error.code === code)
}
