/**
 * Confluence id parsing: page ids are positive 64-bit integers, in decimal.
 *
 * @module
 */

/** A positive decimal integer of at most 19 digits, without leading zeros. */
const DIGITS = /^[1-9]\d{0,18}$/

/** The largest id Confluence's `int64` ids can hold. */
const MAX_ID = 9223372036854775807n

/**
 * Normalizes a Confluence page id.
 *
 * @param value - The id as given.
 * @returns The id, trimmed, or `undefined` when `value` is not a Confluence id.
 */
export const parseConfluenceId = (value: string): string | undefined => {
  const trimmed = value.trim()
  return DIGITS.test(trimmed) && BigInt(trimmed) <= MAX_ID ? trimmed : undefined
}

/**
 * Normalizes a required Confluence page id argument.
 * @param value - The argument as given.
 * @param label - The argument's name, for the error.
 * @returns The id, trimmed.
 * @throws {TypeError} When `value` is not a string holding a Confluence id.
 */
export const requireConfluenceId = (value: unknown, label: string): string => {
  const id = typeof value === 'string' ? parseConfluenceId(value) : undefined
  if (!id) {
    const shown = typeof value === 'string' ? JSON.stringify(value.slice(0, 80)) : typeof value
    throw new TypeError(
      `${label} must be a Confluence page id — the number after /pages/ in the page's URL, ` +
        `such as '123456789'; got ${shown}. Ids come from the provider (a page's id, ` +
        'search() results) — never a title.',
    )
  }
  return id
}
