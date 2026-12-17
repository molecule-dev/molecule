/**
 * Internal helpers shared by the TaxJar client, mapping and provider (not
 * exported from the package).
 *
 * @module
 */

/** A decimal number written as a string, as TaxJar's rates endpoint sends them (`'0.0975'`). */
const DECIMAL_STRING = /^\s*-?(?:\d+(?:\.\d*)?|\.\d+)\s*$/

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a JSON number that may arrive as a number or a decimal string.
 * An empty string, `null` and anything else non-numeric is `undefined` —
 * never `0` (`Number('')` would be).
 * @param value - The field value.
 * @returns The finite number, or `undefined`.
 */
export const toFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && DECIMAL_STRING.test(value)) return Number(value)
  return undefined
}

/**
 * Reads a non-empty string field, trimmed.
 * @param value - The field value.
 * @returns The trimmed string, or `undefined` when absent, blank or not a string.
 */
export const toNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Validates a timeout option.
 * @param value - The requested timeout, or `undefined` for the default.
 * @param fallback - The default timeout.
 * @returns The timeout in milliseconds.
 * @throws {RangeError} When the timeout is not a positive finite number.
 */
export const resolveTimeout = (value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`timeoutMs must be a positive number of milliseconds, got ${value}`)
  }
  return value
}
