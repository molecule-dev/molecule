/**
 * Typed error thrown by gift-cards providers.
 *
 * @module
 */

import type { GiftCardErrorCode } from './types.js'

/** HTTP status each error code maps to. */
const STATUS_BY_CODE: Record<GiftCardErrorCode, number> = {
  invalid_input: 400,
  invalid_amount: 400,
  not_found: 404,
  card_disabled: 409,
  card_expired: 409,
  insufficient_balance: 409,
  refund_exceeds_redeemed: 409,
  currency_mismatch: 409,
  idempotency_conflict: 409,
}

/**
 * Error thrown by gift-cards providers for bad input, an unknown card or a
 * card that cannot take the change. It is a "tagged error" (`statusCode` +
 * `errorKey`), so `@molecule/api-resource`'s `respondError()` answers with its
 * real status (400 / 404 / 409) instead of a generic 500.
 */
export class GiftCardError extends Error {
  /** Machine-readable error code. */
  readonly code: GiftCardErrorCode

  /** HTTP status for API route handlers. */
  readonly statusCode: number

  /** i18n-style key the client maps to a localized message (`giftCards.error.<code>`). */
  readonly errorKey: string

  /**
   * Creates a gift-card error.
   *
   * @param code - Machine-readable error code.
   * @param message - Human-readable message, safe to show to the caller.
   * @param options - Optional underlying cause.
   * @param options.cause - The error that caused this one.
   */
  constructor(code: GiftCardErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'GiftCardError'
    this.code = code
    this.statusCode = STATUS_BY_CODE[code]
    this.errorKey = `giftCards.error.${code}`
  }
}

/**
 * Checks whether a caught value is a {@link GiftCardError}, optionally of one code.
 *
 * @param error - The caught value.
 * @param code - Only match errors with this code.
 * @returns `true` when `error` is a `GiftCardError` (with `code`, when given).
 */
export const isGiftCardError = (
  error: unknown,
  code?: GiftCardErrorCode,
): error is GiftCardError => {
  return error instanceof GiftCardError && (code === undefined || error.code === code)
}
