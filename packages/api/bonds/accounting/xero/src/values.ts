/**
 * Small value helpers shared by the Xero client and resource modules: JSON
 * shape checks, Xero ids and Xero's date formats.
 *
 * @module
 */

/** A Xero id (`ContactID`, `InvoiceID`, `AccountID`, tenant id): a GUID. */
const GUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A calendar date, `YYYY-MM-DD`. */
const CALENDAR_DATE_FORMAT = /^(\d{4})-(\d{2})-(\d{2})$/

/** Xero's `DateString` / `DueDateString` fields: `YYYY-MM-DDT00:00:00`. */
const DATE_STRING_FORMAT = /^(\d{4}-\d{2}-\d{2})T/

/** Xero's legacy JSON date: `/Date(1539993600000+0000)/`. */
const MS_DATE_FORMAT = /^\/Date\((-?\d+)(?:([+-])(\d{2})(\d{2}))?\)\/$/

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Whether a value is a Xero id (a GUID).
 * @param value - The value to check.
 * @returns `true` for a GUID string.
 */
export const isGuid = (value: unknown): value is string =>
  typeof value === 'string' && GUID_FORMAT.test(value)

/**
 * Reads a non-empty string property from a parsed body.
 * @param body - The parsed body.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
export const stringOf = (body: unknown, key: string): string | undefined => {
  if (!isRecord(body)) return undefined
  const value = body[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Reads a finite number property from a parsed body.
 * @param body - The parsed body.
 * @param key - The property to read.
 * @returns The number, or `undefined` when it is absent or not a finite number.
 */
export const numberOf = (body: unknown, key: string): number | undefined => {
  if (!isRecord(body)) return undefined
  const value = body[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Whether a value is a real calendar date written `YYYY-MM-DD` (so
 * `'2026-02-30'` is not).
 * @param value - The value to check.
 * @returns `true` for a valid `YYYY-MM-DD` string.
 */
export const isCalendarDate = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  const match = CALENDAR_DATE_FORMAT.exec(value)
  if (!match) return false
  const [, year, month, day] = match.map(Number) as [number, number, number, number]
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

/**
 * Converts a Xero date to `YYYY-MM-DD`. Prefers the `…String` twin Xero sends
 * beside each date (`DateString: '2018-10-20T00:00:00'`) and falls back to
 * the legacy `/Date(ms+zzzz)/` form, read in the offset it carries.
 * @param dateString - The `…String` field (e.g. `DateString`), if present.
 * @param msDate - The legacy field (e.g. `Date`), if present.
 * @returns The calendar date, or `undefined` when neither field is readable.
 */
export const xeroDate = (dateString: unknown, msDate: unknown): string | undefined => {
  if (typeof dateString === 'string') {
    const match = DATE_STRING_FORMAT.exec(dateString)
    if (match) return match[1]
    if (isCalendarDate(dateString)) return dateString
  }
  if (typeof msDate === 'string') {
    const match = MS_DATE_FORMAT.exec(msDate)
    if (match) {
      const [, ms, sign, hours, minutes] = match
      const offsetMinutes =
        sign === undefined ? 0 : (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes))
      const date = new Date(Number(ms) + offsetMinutes * 60_000)
      if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10)
    }
    if (isCalendarDate(msDate)) return msDate
  }
  return undefined
}
