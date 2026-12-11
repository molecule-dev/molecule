/**
 * Internal booking date and duration validation helpers.
 *
 * @module
 */

/** Maximum accepted booking duration in minutes (1 year). */
export const MAX_BOOKING_DURATION_MINUTES = 525_600

/**
 * Validates that `value` is a string representing a real, finite calendar date or ISO timestamp.
 *
 * @param value - Candidate date or timestamp input.
 * @returns True when `value` parses to a valid finite Date (rejecting rollover dates like `2026-02-31`).
 */
export function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (dateOnly) {
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    const d = new Date(Date.UTC(year, month - 1, day))
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
  }
  const ms = Date.parse(value)
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15
}
