/**
 * Internal helpers shared by the MaxMind client, mapper and provider (not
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
