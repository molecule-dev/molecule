/**
 * Internal helpers shared by the AvaTax client, mapping and provider (not
 * exported from the package).
 *
 * @module
 */

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a finite JSON number. `null`, strings and anything else are
 * `undefined` — never `0`.
 * @param value - The field value.
 * @returns The finite number, or `undefined`.
 */
export const toFiniteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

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
 * Checks an AvaTax code-like setting: a non-blank string no longer than AvaTax allows.
 * @param value - The setting.
 * @param maxLength - AvaTax's limit.
 * @param name - The setting name, for the message.
 * @returns The trimmed value.
 * @throws {TypeError} When the value is blank or not a string.
 * @throws {RangeError} When the value is longer than AvaTax allows.
 */
export const checkAvalaraCode = (value: unknown, maxLength: number, name: string): string => {
  const trimmed = toNonEmptyString(value)
  if (trimmed === undefined) {
    throw new TypeError(`${name} must be a non-empty string, got ${JSON.stringify(value)}`)
  }
  if (trimmed.length > maxLength) {
    throw new RangeError(
      `${name} must be at most ${maxLength} characters for AvaTax, got ${trimmed.length}`,
    )
  }
  return trimmed
}

/**
 * Rounds away binary floating-point noise (`3 * 19.99` is
 * `59.970000000000006`) without changing any real decimal value.
 * @param value - The number.
 * @param decimals - How many decimal places to keep.
 * @returns The rounded number.
 */
export const roundDecimal = (value: number, decimals: number): number => {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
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
