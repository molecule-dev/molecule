/**
 * Date, date-time, UTC-offset and duration values (RFC 5545 §3.3.4–3.3.6,
 * §3.3.14), plus wall-clock ⇄ instant conversion through the runtime's IANA
 * time-zone database (`Intl`).
 *
 * @module
 */

/** A calendar date. */
export interface DateParts {
  /** Four-digit year. */
  year: number
  /** Month, 1–12. */
  month: number
  /** Day of month, 1–31. */
  day: number
}

/** A wall-clock date-time with no zone attached. */
export interface WallTime extends DateParts {
  /** Hour, 0–23. */
  hour: number
  /** Minute, 0–59. */
  minute: number
  /** Second, 0–59. */
  second: number
}

/**
 * The four forms an RFC 5545 date-time property value can take.
 */
export type TimeValue =
  | { kind: 'utc'; ms: number }
  | { kind: 'zoned'; wall: WallTime; tz: string }
  | { kind: 'floating'; wall: WallTime }
  | { kind: 'date'; date: DateParts }

/** Milliseconds in one day. */
export const DAY_MS = 86_400_000

/**
 * `Date.UTC` that also handles years 0–99 (which `Date.UTC` maps to 19xx).
 *
 * @param year - Full year.
 * @param month - Month, 1–12.
 * @param day - Day of month.
 * @param hour - Hour.
 * @param minute - Minute.
 * @param second - Second.
 * @returns Milliseconds since the epoch.
 */
export const utcMs = (
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number => {
  const date = new Date(Date.UTC(2000, month - 1, day, hour, minute, second))
  date.setUTCFullYear(year, month - 1, day)
  return date.getTime()
}

/**
 * Milliseconds of a wall time read as if it were UTC.
 *
 * @param wall - The wall time.
 * @returns Milliseconds since the epoch.
 */
export const wallMs = (wall: WallTime): number =>
  utcMs(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second)

/**
 * Milliseconds of a date at 00:00 UTC.
 *
 * @param date - The date.
 * @returns Milliseconds since the epoch.
 */
export const dateMs = (date: DateParts): number => utcMs(date.year, date.month, date.day)

/**
 * The UTC wall time of an instant.
 *
 * @param ms - Milliseconds since the epoch.
 * @returns Its UTC wall time (seconds truncated).
 */
export const wallFromUtc = (ms: number): WallTime => {
  const date = new Date(ms)
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  }
}

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/**
 * Number of days in a month of the proleptic Gregorian calendar.
 *
 * @param year - Full year.
 * @param month - Month, 1–12.
 * @returns 28–31.
 */
export const daysInMonth = (year: number, month: number): number => {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  return month === 2 && leap ? 29 : MONTH_DAYS[month - 1]!
}

/**
 * Whether the parts form a real calendar date in years 0000–9999.
 *
 * @param year - Year.
 * @param month - Month.
 * @param day - Day.
 * @returns `true` for a valid date.
 */
const isValidDate = (year: number, month: number, day: number): boolean =>
  year >= 0 &&
  year <= 9999 &&
  month >= 1 &&
  month <= 12 &&
  day >= 1 &&
  day <= daysInMonth(year, month)

/**
 * Builds a validated wall time.
 *
 * @param parts - Year, month, day, hour, minute, second.
 * @returns The wall time, or `undefined` when a part is out of range.
 */
const makeWall = (parts: number[]): WallTime | undefined => {
  const [year, month, day, hour, minute, second] = parts as [
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  if (!isValidDate(year, month, day) || hour > 23 || minute > 59 || second > 60) return undefined
  return { year, month, day, hour, minute, second: Math.min(second, 59) }
}

const pad = (value: number, width = 2): string => String(value).padStart(width, '0')

/**
 * Formats a date as `YYYYMMDD`.
 *
 * @param date - The date.
 * @returns The DATE value.
 */
export const formatDate = (date: DateParts): string =>
  `${pad(date.year, 4)}${pad(date.month)}${pad(date.day)}`

/**
 * Formats a wall time as `YYYYMMDDTHHMMSS` (floating or with `TZID`).
 *
 * @param wall - The wall time.
 * @returns The DATE-TIME value.
 */
export const formatWall = (wall: WallTime): string =>
  `${formatDate(wall)}T${pad(wall.hour)}${pad(wall.minute)}${pad(wall.second)}`

/**
 * Formats an instant as a UTC DATE-TIME, `YYYYMMDDTHHMMSSZ`.
 *
 * @param ms - Milliseconds since the epoch.
 * @returns The DATE-TIME value.
 */
export const formatUtc = (ms: number): string => `${formatWall(wallFromUtc(ms))}Z`

/**
 * Formats a wall time as ISO 8601 `YYYY-MM-DDTHH:MM:SS` (the form `parse()`
 * returns for zoned and floating times).
 *
 * @param wall - The wall time.
 * @returns The ISO string.
 */
export const isoWall = (wall: WallTime): string =>
  `${isoDate(wall)}T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}`

/**
 * Formats a date as ISO 8601 `YYYY-MM-DD`.
 *
 * @param date - The date.
 * @returns The ISO string.
 */
export const isoDate = (date: DateParts): string =>
  `${pad(date.year, 4)}-${pad(date.month)}-${pad(date.day)}`

/** Parsed caller-supplied time string. */
export type InputTime =
  | { kind: 'date'; date: DateParts }
  | { kind: 'wall'; wall: WallTime }
  | { kind: 'instant'; ms: number }

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i
const BASIC_DATE = /^(\d{4})(\d{2})(\d{2})$/
const BASIC_DATE_TIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i

/**
 * Parses a time string a caller passed: `YYYY-MM-DD`, an ISO 8601 date-time
 * (`2026-05-01T10:00`, optional seconds and fraction, optional `Z` or
 * `±HH:MM` offset), or the iCalendar basic forms (`20260501`,
 * `20260501T100000`, `20260501T100000Z`).
 *
 * @param input - The string.
 * @returns The parsed form, or `undefined` when it matches none or a part is
 *   out of range.
 */
export const parseInputTime = (input: string): InputTime | undefined => {
  const value = input.trim()
  const dateMatch = ISO_DATE.exec(value) ?? BASIC_DATE.exec(value)
  if (dateMatch) {
    const [year, month, day] = dateMatch.slice(1, 4).map(Number) as [number, number, number]
    return isValidDate(year, month, day) ? { kind: 'date', date: { year, month, day } } : undefined
  }
  const iso = ISO_DATE_TIME.exec(value)
  const basic = iso ? undefined : BASIC_DATE_TIME.exec(value)
  const match = iso ?? basic
  if (!match) return undefined
  const wall = makeWall(match.slice(1, 7).map((part) => Number(part ?? 0)))
  if (!wall || wall.second !== Number(match[6] ?? 0)) return undefined
  const zone = match[7]?.toUpperCase()
  if (zone === undefined) return { kind: 'wall', wall }
  if (zone === 'Z') return { kind: 'instant', ms: wallMs(wall) }
  const digits = zone.slice(1).replace(':', '')
  const hours = Number(digits.slice(0, 2))
  const minutes = Number(digits.slice(2) || 0)
  if (hours > 23 || minutes > 59) return undefined
  const sign = zone[0] === '-' ? -1 : 1
  return { kind: 'instant', ms: wallMs(wall) - sign * (hours * 3600 + minutes * 60) * 1000 }
}

const ICAL_DATE_TIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/

/**
 * Parses an iCalendar DATE-TIME value.
 *
 * @param value - `YYYYMMDDTHHMMSS` with an optional `Z` (case-insensitive).
 * @returns The wall time and whether it is UTC, or `undefined`.
 */
export const parseICalDateTime = (value: string): { wall: WallTime; utc: boolean } | undefined => {
  const match = ICAL_DATE_TIME.exec(value.trim().toUpperCase())
  if (!match) return undefined
  const wall = makeWall(match.slice(1, 7).map(Number))
  return wall ? { wall, utc: match[7] === 'Z' } : undefined
}

/**
 * Parses an iCalendar DATE value.
 *
 * @param value - `YYYYMMDD`.
 * @returns The date, or `undefined`.
 */
export const parseICalDate = (value: string): DateParts | undefined => {
  const match = BASIC_DATE.exec(value.trim())
  if (!match) return undefined
  const [year, month, day] = match.slice(1, 4).map(Number) as [number, number, number]
  return isValidDate(year, month, day) ? { year, month, day } : undefined
}

/**
 * Adds days to a date.
 *
 * @param date - The date.
 * @param days - Days to add (may be negative).
 * @returns The new date.
 */
export const addDays = (date: DateParts, days: number): DateParts => {
  const wall = wallFromUtc(dateMs(date) + days * DAY_MS)
  return { year: wall.year, month: wall.month, day: wall.day }
}

/**
 * Formats a signed duration (RFC 5545 §3.3.6) in its shortest exact form:
 * `P2W`, `P1D`, `PT1H30M`, `-PT15M`, `PT0S`. Minutes are written between
 * hours and seconds when both are present, as the grammar requires.
 *
 * @param totalSeconds - Whole seconds; negative for "before".
 * @returns The DURATION value.
 */
export const formatDuration = (totalSeconds: number): string => {
  const sign = totalSeconds < 0 ? '-' : ''
  let rest = Math.abs(totalSeconds)
  if (rest === 0) return 'PT0S'
  if (rest % (7 * 86_400) === 0) return `${sign}P${rest / (7 * 86_400)}W`
  const days = Math.floor(rest / 86_400)
  rest -= days * 86_400
  const hours = Math.floor(rest / 3600)
  rest -= hours * 3600
  const minutes = Math.floor(rest / 60)
  const seconds = rest - minutes * 60
  let time = ''
  if (hours > 0) time += `${hours}H`
  if (minutes > 0 || (hours > 0 && seconds > 0)) time += `${minutes}M`
  if (seconds > 0) time += `${seconds}S`
  return `${sign}P${days > 0 ? `${days}D` : ''}${time ? `T${time}` : ''}`
}

const DURATION = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/

/**
 * Parses a DURATION value (lenient: weeks may be combined with days).
 *
 * @param value - E.g. `-PT15M`, `P1DT2H`, `-P0DT0H10M0S`.
 * @returns Signed whole seconds, or `undefined` when malformed.
 */
export const parseDuration = (value: string): number | undefined => {
  const text = value.trim().toUpperCase()
  const match = DURATION.exec(text)
  if (!match || text.endsWith('P') || text.endsWith('T')) return undefined
  const [weeks, days, hours, minutes, seconds] = match
    .slice(2, 7)
    .map((part) => Number(part ?? 0)) as [number, number, number, number, number]
  const total = (((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds
  return match[1] === '-' ? -total : total
}

/**
 * Formats a UTC offset (RFC 5545 §3.3.14): `+0100`, `-0430`, `+0000`,
 * seconds appended only when present.
 *
 * @param offsetSeconds - Offset east of UTC, in seconds.
 * @returns The UTC-OFFSET value.
 */
export const formatOffset = (offsetSeconds: number): string => {
  const sign = offsetSeconds < 0 ? '-' : '+'
  const abs = Math.abs(offsetSeconds)
  const hours = Math.floor(abs / 3600)
  const minutes = Math.floor((abs % 3600) / 60)
  const seconds = abs % 60
  return `${sign}${pad(hours)}${pad(minutes)}${seconds ? pad(seconds) : ''}`
}

const OFFSET = /^([+-])(\d{2})(\d{2})(\d{2})?$/

/**
 * Parses a UTC-OFFSET value.
 *
 * @param value - `+HHMM` or `+HHMMSS`.
 * @returns Offset east of UTC in seconds, or `undefined`.
 */
export const parseOffset = (value: string): number | undefined => {
  const match = OFFSET.exec(value.trim())
  if (!match) return undefined
  const total = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? 0)
  return match[1] === '-' && total > 0 ? -total : total
}

const formatters = new Map<string, Intl.DateTimeFormat>()
const MAX_CACHED_ZONES = 1000

/**
 * The cached wall-clock formatter for a zone.
 *
 * @param tz - IANA zone name (already validated).
 * @returns The formatter.
 */
const formatterFor = (tz: string): Intl.DateTimeFormat => {
  let formatter = formatters.get(tz)
  if (!formatter) {
    if (formatters.size >= MAX_CACHED_ZONES) formatters.clear()
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      era: 'short',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    formatters.set(tz, formatter)
  }
  return formatter
}

/**
 * Whether the runtime's time-zone database knows a zone name.
 *
 * @param tz - Candidate zone name.
 * @returns `true` when `Intl` accepts it.
 */
export const isKnownTimezone = (tz: string): boolean => {
  if (formatters.has(tz)) return true
  try {
    formatterFor(tz)
    return true
  } catch (_error) {
    return false
  }
}

/**
 * The wall-clock time of an instant in a zone.
 *
 * @param ms - Milliseconds since the epoch.
 * @param tz - IANA zone name.
 * @returns The zone's wall time at that instant (seconds truncated).
 */
export const wallInZone = (ms: number, tz: string): WallTime => {
  const parts: Record<string, string> = {}
  for (const part of formatterFor(tz).formatToParts(new Date(ms))) parts[part.type] = part.value
  const yearOfEra = Number(parts.year)
  return {
    year: parts.era === 'BC' || parts.era === 'B' ? 1 - yearOfEra : yearOfEra,
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  }
}

/**
 * A zone's UTC offset at an instant.
 *
 * @param ms - Milliseconds since the epoch.
 * @param tz - IANA zone name.
 * @returns Offset east of UTC, in seconds.
 */
export const offsetInZone = (ms: number, tz: string): number => {
  const whole = Math.floor(ms / 1000) * 1000
  return Math.round((wallMs(wallInZone(whole, tz)) - whole) / 1000)
}

/**
 * Converts a wall-clock time to an instant given an offset function. A time
 * inside a spring-forward gap uses the offset before the gap, and a repeated
 * fall-back time resolves to its first occurrence (RFC 5545 §3.3.5).
 *
 * @param wall - The wall time.
 * @param offsetAt - Offset east of UTC (seconds) in effect at an instant.
 * @returns Milliseconds since the epoch.
 */
export const wallToInstant = (wall: WallTime, offsetAt: (ms: number) => number): number => {
  const local = wallMs(wall)
  const before = offsetAt(local - DAY_MS)
  const after = offsetAt(local + DAY_MS)
  const withBefore = local - before * 1000
  if (before === after) return withBefore
  const withAfter = local - after * 1000
  const beforeHolds = offsetAt(withBefore) === before
  const afterHolds = offsetAt(withAfter) === after
  if (beforeHolds && afterHolds) return Math.min(withBefore, withAfter)
  return afterHolds ? withAfter : withBefore
}

/**
 * Converts a wall-clock time in an IANA zone to an instant.
 *
 * @param wall - The wall time.
 * @param tz - IANA zone name.
 * @returns Milliseconds since the epoch.
 */
export const zonedToInstant = (wall: WallTime, tz: string): number =>
  wallToInstant(wall, (ms) => offsetInZone(ms, tz))
