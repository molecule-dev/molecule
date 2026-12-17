/**
 * Shared input validation every gift-cards bond applies before it touches a
 * balance: integer-cent amounts, currency codes, and the one code
 * normalization lookups and hashes are based on.
 *
 * @module
 */

import { GiftCardError } from './errors.js'

/** Largest accepted amount: integer cents must stay exact in a JS number. */
export const MAX_GIFT_CARD_AMOUNT_CENTS = Number.MAX_SAFE_INTEGER

/** Longest raw code input accepted for normalization (spaces and hyphens included). */
export const MAX_GIFT_CARD_CODE_INPUT_LENGTH = 128

/** Format of a normalized code: 4 to 64 upper-case ASCII letters and digits. */
export const NORMALIZED_GIFT_CARD_CODE_PATTERN = /^[A-Z0-9]{4,64}$/

/** Separators a customer may type inside a code: whitespace and hyphens. */
const CODE_SEPARATORS = /[\s-]+/gu

/** ASCII letters and digits only (checked BEFORE upper-casing, so `ß` or `ı` never map to ASCII). */
const ASCII_ALPHANUMERIC = /^[A-Za-z0-9]+$/

/** An ISO 4217 alphabetic currency code, any case. */
const CURRENCY_CODE = /^[A-Za-z]{3}$/

/**
 * Checks whether a value is a valid amount of cents: a positive safe integer.
 * Floats (`19.99`), zero, negatives, `NaN`, `Infinity`, numeric strings and
 * bigints are all invalid.
 *
 * @param value - The candidate amount.
 * @returns `true` for a positive safe integer.
 */
export const isValidAmountCents = (value: unknown): value is number => {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * Validates an amount of cents.
 *
 * @param value - The candidate amount.
 * @param field - Field name for the error message.
 * @returns The amount, unchanged.
 * @throws {GiftCardError} `invalid_amount` unless the value is a positive safe integer.
 */
export const validateAmountCents = (value: unknown, field = 'amountCents'): number => {
  if (isValidAmountCents(value)) return value
  const got =
    typeof value === 'number' ? String(value) : value === null ? 'null' : `a ${typeof value}`
  throw new GiftCardError(
    'invalid_amount',
    `${field} must be a positive whole number of cents (2500 = 25.00), got ${got}.`,
  )
}

/**
 * Normalizes a gift-card code the way every bond hashes and compares it:
 * whitespace and hyphens are removed and letters are upper-cased, so
 * `7kqm-3xwd 9tpa…` and `7KQM3XWD9TPA…` are the same code.
 *
 * @param code - The code as entered.
 * @returns The normalized code, or `null` when the input is not a string of
 *   ASCII letters and digits (4 to 64 of them after removing separators).
 */
export const normalizeGiftCardCode = (code: unknown): string | null => {
  if (typeof code !== 'string' || code.length > MAX_GIFT_CARD_CODE_INPUT_LENGTH) return null
  const compact = code.replace(CODE_SEPARATORS, '')
  if (!ASCII_ALPHANUMERIC.test(compact)) return null
  const normalized = compact.toUpperCase()
  return NORMALIZED_GIFT_CARD_CODE_PATTERN.test(normalized) ? normalized : null
}

/**
 * Validates an ISO 4217 currency code and upper-cases it.
 *
 * @param value - The candidate code (e.g. `'usd'`).
 * @param field - Field name for the error message.
 * @returns The upper-case code (e.g. `'USD'`).
 * @throws {GiftCardError} `invalid_input` unless the value is three ASCII letters.
 */
export const normalizeCurrency = (value: unknown, field = 'currency'): string => {
  if (typeof value !== 'string' || !CURRENCY_CODE.test(value)) {
    throw new GiftCardError(
      'invalid_input',
      `${field} must be a three-letter ISO 4217 code such as "USD".`,
    )
  }
  return value.toUpperCase()
}
