/**
 * Time zone arithmetic on the runtime's own time zone database (`Intl`):
 * offsets, the UTC instant of a local midnight, and ISO strings in a zone.
 * Calendly speaks UTC only; these turn the caller's zone into UTC and back.
 *
 * @module
 */

/** `Intl.DateTimeFormat` instances by time zone (building one is slow). */
const formatters = new Map<string, Intl.DateTimeFormat>()

/**
 * Returns a formatter that prints the wall-clock fields of an instant in a zone.
 * @param timeZone - An IANA time zone the runtime knows.
 * @returns The formatter.
 */
const formatterFor = (timeZone: string): Intl.DateTimeFormat => {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    formatters.set(timeZone, formatter)
  }
  return formatter
}

/**
 * The zone's UTC offset at an instant, in minutes (east of UTC is positive).
 * @param ms - The instant, in epoch milliseconds.
 * @param timeZone - An IANA time zone the runtime knows.
 * @returns The offset in minutes (e.g. `60` for Europe/Rome in winter).
 */
export const zoneOffsetMinutes = (ms: number, timeZone: string): number => {
  const wholeSecond = Math.floor(ms / 1000) * 1000
  const parts = formatterFor(timeZone).formatToParts(new Date(wholeSecond))
  const field = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value)
  const wallClockAsUtc = Date.UTC(
    field('year'),
    field('month') - 1,
    field('day'),
    field('hour'),
    field('minute'),
    field('second'),
  )
  return Math.round((wallClockAsUtc - wholeSecond) / 60_000)
}

/**
 * The instant a calendar date starts (local midnight) in a zone.
 * @param date - A real calendar date, `YYYY-MM-DD`.
 * @param timeZone - An IANA time zone the runtime knows.
 * @returns The instant, in epoch milliseconds.
 */
export const zonedDayStart = (date: string, timeZone: string): number => {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  const midnightAsUtc = Date.UTC(year, month - 1, day)
  const firstGuess = midnightAsUtc - zoneOffsetMinutes(midnightAsUtc, timeZone) * 60_000
  // The offset at the guess may differ when a DST change falls near midnight;
  // a second pass with the offset in force at the guess settles it.
  return midnightAsUtc - zoneOffsetMinutes(firstGuess, timeZone) * 60_000
}

/**
 * Formats an instant as an ISO 8601 date-time in a zone, with its offset
 * (`2026-12-20T10:00:00+01:00`; `Z` when the offset is zero).
 * @param ms - The instant, in epoch milliseconds.
 * @param timeZone - An IANA time zone the runtime knows.
 * @returns The ISO string; milliseconds appear only when they are not zero.
 */
export const formatInZone = (ms: number, timeZone: string): string => {
  const offset = zoneOffsetMinutes(ms, timeZone)
  const local = new Date(ms + offset * 60_000).toISOString()
  const wallClock = local.endsWith('.000Z') ? local.slice(0, 19) : local.slice(0, 23)
  if (offset === 0) return `${wallClock}Z`
  const sign = offset > 0 ? '+' : '-'
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')
  const minutes = String(Math.abs(offset) % 60).padStart(2, '0')
  return `${wallClock}${sign}${hours}:${minutes}`
}
