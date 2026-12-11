/**
 * Internal medication date validation helper.
 *
 * @module
 */

/**
 * Returns true when `value` is a real calendar `YYYY-MM-DD` date or parseable finite date string.
 *
 * @param value - Candidate date or timestamp input.
 * @returns True when `value` parses to a valid finite Date.
 */
export function isValidDateInput(value: string): boolean {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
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
