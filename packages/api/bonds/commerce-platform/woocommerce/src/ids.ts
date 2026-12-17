/**
 * WooCommerce record ids: positive integers (WordPress post and user ids).
 *
 * @module
 */

/** A WooCommerce id as text: 1–20 digits, no leading zero. */
const ID_FORMAT = /^[1-9]\d{0,19}$/

/**
 * Converts an id a caller passed into the path segment of a WooCommerce
 * record. Accepts the id as a string (`'123'`, surrounding whitespace
 * ignored) or, from an untyped webhook payload, as a number.
 * Anything else — a slug, an order number such as `'#1001'`, an email,
 * another platform's id, `0` (a guest) — cannot name a record.
 * @param id - The caller's id.
 * @returns The id as digits, or `undefined` when the value cannot name a record.
 */
export const toWooId = (id: unknown): string | undefined => {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0 ? String(id) : undefined
  if (typeof id !== 'string') return undefined
  const value = id.trim()
  return ID_FORMAT.test(value) ? value : undefined
}
