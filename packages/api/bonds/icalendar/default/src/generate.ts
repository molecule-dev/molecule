/**
 * RFC 5545 / RFC 5546 (iTIP) generation: calendars, feeds and invitations.
 *
 * Every caller value is validated before anything is written. Free text is
 * TEXT-escaped, display names are quoted parameter values, and values that
 * are written verbatim (uid, email, url, rrule, time zone) are refused when
 * they contain a line break or control character — so untrusted input can
 * never start a new property or component.
 *
 * @module
 */

import type {
  ICalAlarm,
  ICalAttendee,
  ICalCalendarOptions,
  ICalEvent,
  ICalMethod,
} from '@molecule/api-icalendar'

import { formatContentLine } from './content-line.js'
import {
  dateMs,
  formatDate,
  formatDuration,
  formatUtc,
  formatWall,
  parseInputTime,
  type TimeValue,
  wallFromUtc,
  wallInZone,
  wallMs,
  zonedToInstant,
} from './datetime.js'
import { invalidInput } from './errors.js'
import { CRLF } from './fold.js'
import { validateRRule } from './rrule.js'
import {
  assertNoControlChars,
  escapeText,
  isAbsoluteUrl,
  isEmailAddress,
  isParamText,
  quoteParamValue,
} from './text.js'
import { type ResolvedZone, resolveZoneName } from './timezones.js'
import { buildVTimezone } from './vtimezone.js'

/** What `generate()` needs from the provider. */
export interface GenerateContext {
  /** `PRODID` written when the calendar gives none. */
  prodId: string
  /** Clock for `DTSTAMP` when an event gives no `stamp`. */
  now: () => Date
}

const METHODS: readonly ICalMethod[] = ['PUBLISH', 'REQUEST', 'REPLY', 'CANCEL']
const STATUSES: readonly string[] = ['TENTATIVE', 'CONFIRMED', 'CANCELLED']
const ROLES: readonly string[] = ['REQ-PARTICIPANT', 'OPT-PARTICIPANT', 'CHAIR', 'NON-PARTICIPANT']
const PARTSTATS: readonly string[] = ['NEEDS-ACTION', 'ACCEPTED', 'DECLINED', 'TENTATIVE']
const ALARM_ACTIONS: readonly string[] = ['DISPLAY', 'EMAIL']

/**
 * Years after a recurring event's start that its `VTIMEZONE` lists explicitly
 * when the zone has no single yearly rule (a derived yearly rule covers all
 * later years by itself).
 */
const RECURRENCE_COVER_YEARS = 10

/** Most distinct years the events of one time zone may span. */
const MAX_ZONE_YEARS = 500

/** The largest `SEQUENCE` (an RFC 5545 INTEGER) the bond writes. */
export const MAX_SEQUENCE = 2_147_483_647

/** One validated event, ready to write. */
interface PreparedEvent {
  /** Its `UID`. */
  uid: string
  /** The `VEVENT` content lines (folded). */
  lines: string[]
  /** The IANA zone its times use and the UTC years they need, if zoned. */
  zone?: { tz: string; years: number[] }
}

/**
 * Throws unless the value is a string.
 *
 * @param value - The value.
 * @param field - Input path.
 * @returns The string.
 * @throws {ICalendarError} When it is not a string.
 */
const requireString = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw invalidInput(field, 'must be a string.')
  return value
}

/**
 * Throws unless the value is a valid `Date`.
 *
 * @param value - The value.
 * @param field - Input path.
 * @returns Its milliseconds since the epoch.
 * @throws {ICalendarError} When it is not a valid Date.
 */
const requireDate = (value: unknown, field: string): number => {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw invalidInput(field, 'must be a valid Date.')
  }
  return value.getTime()
}

/**
 * Throws unless the value is a finite number.
 *
 * @param value - The value.
 * @param field - Input path.
 * @returns The number.
 * @throws {ICalendarError} When it is not a finite number.
 */
const requireNumber = (value: unknown, field: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw invalidInput(field, 'must be a finite number.')
  return value
}

/**
 * Throws unless the value is one of the allowed strings.
 *
 * @param value - The value.
 * @param allowed - The allowed values.
 * @param field - Input path.
 * @returns The value.
 * @throws {ICalendarError} When it is not allowed.
 */
const requireOneOf = <T extends string>(
  value: unknown,
  allowed: readonly string[],
  field: string,
): T => {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw invalidInput(field, `must be one of ${allowed.map((item) => `"${item}"`).join(', ')}.`)
  }
  return value as T
}

/**
 * Resolves a caller-supplied time zone.
 *
 * @param name - The zone name.
 * @param field - Input path.
 * @returns The resolved zone.
 * @throws {ICalendarError} When the runtime does not know the zone.
 */
const requireZone = (name: unknown, field: string): ResolvedZone => {
  const zone = typeof name === 'string' ? resolveZoneName(name) : undefined
  if (!zone || (zone.kind === 'iana' && !isParamText(zone.tz))) {
    throw invalidInput(
      field,
      `${JSON.stringify(name)} is not a time zone this runtime knows. Use an IANA name such as "America/New_York" or "Europe/Berlin".`,
    )
  }
  return zone
}

/**
 * Checks a time value's year is writable (0000–9999).
 *
 * @param value - The time value.
 * @param field - Input path.
 * @returns The value.
 * @throws {ICalendarError} When the year is out of range.
 */
const checkYear = (value: TimeValue, field: string): TimeValue => {
  const year =
    value.kind === 'utc'
      ? wallFromUtc(value.ms).year
      : value.kind === 'date'
        ? value.date.year
        : value.wall.year
  if (year < 0 || year > 9999) throw invalidInput(field, 'must fall in the years 0000–9999.')
  return value
}

/**
 * Normalizes a caller time (`Date` or string) to one of the four RFC 5545
 * forms, applying the event's zone.
 *
 * @param input - The caller value.
 * @param zone - The event's resolved zone, if any.
 * @param allDay - Whether the event is all-day (`undefined`: not stated).
 * @param field - Input path.
 * @returns The time value.
 * @throws {ICalendarError} When the value is malformed or does not match `allDay`.
 */
const normalizeTime = (
  input: unknown,
  zone: ResolvedZone | undefined,
  allDay: boolean | undefined,
  field: string,
): TimeValue => {
  const fromInstant = (ms: number): TimeValue =>
    zone?.kind === 'iana'
      ? { kind: 'zoned', wall: wallInZone(ms, zone.tz), tz: zone.tz }
      : { kind: 'utc', ms }
  if (input instanceof Date) {
    const ms = requireDate(input, field)
    if (allDay) {
      throw invalidInput(
        field,
        'is a Date, but the event is all-day. Pass the calendar date as a string such as "2026-05-01" — a Date is an instant, and its date depends on the time zone.',
      )
    }
    return checkYear(fromInstant(ms), field)
  }
  if (typeof input !== 'string') {
    throw invalidInput(
      field,
      'must be a Date or a string such as "2026-05-01T10:00:00" or "2026-05-01".',
    )
  }
  const parsed = parseInputTime(input)
  if (!parsed) {
    throw invalidInput(
      field,
      `${JSON.stringify(input.slice(0, 40))} is not a date or date-time. Use "YYYY-MM-DD" (all-day), "YYYY-MM-DDTHH:MM:SS" (wall-clock time) or an ISO instant such as "2026-05-01T14:00:00Z".`,
    )
  }
  if (parsed.kind === 'date') {
    if (allDay === false) {
      throw invalidInput(
        field,
        'is a date without a time, but allDay is false. Add a time ("2026-05-01T10:00:00") or set allDay: true.',
      )
    }
    return { kind: 'date', date: parsed.date }
  }
  if (allDay) {
    throw invalidInput(
      field,
      'has a time, but the event is all-day. Pass the date only, such as "2026-05-01".',
    )
  }
  if (parsed.kind === 'instant') return checkYear(fromInstant(parsed.ms), field)
  if (zone?.kind === 'iana') return { kind: 'zoned', wall: parsed.wall, tz: zone.tz }
  if (zone?.kind === 'utc') return checkYear({ kind: 'utc', ms: wallMs(parsed.wall) }, field)
  return { kind: 'floating', wall: parsed.wall }
}

/**
 * A comparable number for a time value (instants in ms; wall times and dates
 * read as UTC).
 *
 * @param value - The time value.
 * @returns Milliseconds.
 */
const comparable = (value: TimeValue): number => {
  if (value.kind === 'utc') return value.ms
  if (value.kind === 'date') return dateMs(value.date)
  return wallMs(value.wall)
}

/**
 * The UTC year a time value falls in.
 *
 * @param value - A zoned time value.
 * @param tz - Its IANA zone.
 * @returns The UTC year.
 */
const utcYearOf = (value: TimeValue, tz: string): number =>
  value.kind === 'zoned'
    ? wallFromUtc(zonedToInstant(value.wall, tz)).year
    : wallFromUtc(comparable(value)).year

/**
 * Writes a date or date-time property.
 *
 * @param name - Property name.
 * @param value - The time value.
 * @returns The folded content line.
 */
const timeLine = (name: string, value: TimeValue): string => {
  switch (value.kind) {
    case 'utc':
      return formatContentLine(name, formatUtc(value.ms))
    case 'zoned':
      return formatContentLine(name, formatWall(value.wall), [['TZID', value.tz]])
    case 'floating':
      return formatContentLine(name, formatWall(value.wall))
    case 'date':
      return formatContentLine(name, formatDate(value.date), [['VALUE', 'DATE']])
  }
}

/**
 * Validates an email and returns its `mailto:` URI.
 *
 * @param value - The email (a leading `mailto:` is accepted).
 * @param field - Input path.
 * @returns The `mailto:` URI.
 * @throws {ICalendarError} When it is not a plain email address.
 */
const calAddress = (value: unknown, field: string): string => {
  const email = requireString(value, field)
  assertNoControlChars(email, field)
  const address = email.trim().replace(/^mailto:/i, '')
  if (!isEmailAddress(address)) {
    throw invalidInput(field, `${JSON.stringify(email.slice(0, 80))} is not an email address.`)
  }
  return `mailto:${address}`
}

/**
 * The quoted `CN` parameter for an optional display name.
 *
 * @param name - The display name.
 * @param field - Input path.
 * @returns `[['CN', …]]`, or `[]` when there is no name.
 * @throws {ICalendarError} When the name is not a string.
 */
const cnParam = (name: unknown, field: string): [string, string][] => {
  if (name === undefined) return []
  const quoted = quoteParamValue(requireString(name, field))
  return quoted === '""' ? [] : [['CN', quoted]]
}

/**
 * Writes one `ATTENDEE` line.
 *
 * @param attendee - The attendee.
 * @param field - Input path.
 * @returns The folded content line.
 * @throws {ICalendarError} When a field is invalid.
 */
const attendeeLine = (attendee: ICalAttendee, field: string): string => {
  if (!attendee || typeof attendee !== 'object')
    throw invalidInput(field, 'must be an object with an email.')
  const params: [string, string][] = cnParam(attendee.name, `${field}.name`)
  if (attendee.role !== undefined)
    params.push(['ROLE', requireOneOf(attendee.role, ROLES, `${field}.role`)])
  if (attendee.partstat !== undefined) {
    params.push(['PARTSTAT', requireOneOf(attendee.partstat, PARTSTATS, `${field}.partstat`)])
  }
  if (attendee.rsvp !== undefined) {
    if (typeof attendee.rsvp !== 'boolean')
      throw invalidInput(`${field}.rsvp`, 'must be a boolean.')
    params.push(['RSVP', attendee.rsvp ? 'TRUE' : 'FALSE'])
  }
  return formatContentLine('ATTENDEE', calAddress(attendee.email, `${field}.email`), params)
}

/**
 * Writes one `VALARM` component.
 *
 * @param alarm - The reminder.
 * @param event - Its event (for the default description and EMAIL recipient).
 * @param organizerAddress - The organizer's `mailto:` URI, if any.
 * @param field - Input path.
 * @returns The content lines.
 * @throws {ICalendarError} When a field is invalid.
 */
const alarmLines = (
  alarm: ICalAlarm,
  event: ICalEvent,
  organizerAddress: string | undefined,
  field: string,
): string[] => {
  if (!alarm || typeof alarm !== 'object')
    throw invalidInput(field, 'must be an object with triggerMinutesBefore.')
  const minutes = requireNumber(alarm.triggerMinutesBefore, `${field}.triggerMinutesBefore`)
  const action =
    alarm.action === undefined
      ? 'DISPLAY'
      : requireOneOf(alarm.action, ALARM_ACTIONS, `${field}.action`)
  const description =
    alarm.description === undefined ? '' : requireString(alarm.description, `${field}.description`)
  const text = description || event.summary || 'Reminder'
  const lines = [
    'BEGIN:VALARM',
    formatContentLine('ACTION', action),
    formatContentLine('TRIGGER', formatDuration(Math.round(-minutes * 60))),
    formatContentLine('DESCRIPTION', escapeText(text)),
  ]
  if (action === 'EMAIL') {
    if (!organizerAddress) {
      throw invalidInput(
        field,
        'is an EMAIL reminder, which is mailed to the organizer — set event.organizer or use action "DISPLAY".',
      )
    }
    lines.push(formatContentLine('SUMMARY', escapeText(event.summary || 'Reminder')))
    lines.push(formatContentLine('ATTENDEE', organizerAddress))
  }
  lines.push('END:VALARM')
  return lines
}

/**
 * Validates one event and writes its `VEVENT`.
 *
 * @param event - The event.
 * @param field - Input path of the event.
 * @param calendarZone - The calendar's default zone, if any.
 * @param method - The calendar's iTIP method, if any.
 * @param ctx - Provider settings.
 * @returns The prepared event.
 * @throws {ICalendarError} When a field is invalid.
 */
const prepareEvent = (
  event: ICalEvent,
  field: string,
  calendarZone: ResolvedZone | undefined,
  method: ICalMethod | undefined,
  ctx: GenerateContext,
): PreparedEvent => {
  if (!event || typeof event !== 'object') throw invalidInput(field, 'must be an event object.')

  const uid = requireString(event.uid, `${field}.uid`)
  assertNoControlChars(uid, `${field}.uid`)
  if (!uid.trim()) {
    throw invalidInput(
      `${field}.uid`,
      'is empty. Use a stable, unique id such as `${record.id}@your-domain`.',
    )
  }
  const summary = requireString(event.summary, `${field}.summary`)

  if (event.allDay !== undefined && typeof event.allDay !== 'boolean') {
    throw invalidInput(`${field}.allDay`, 'must be a boolean.')
  }
  const zone =
    event.timezone !== undefined ? requireZone(event.timezone, `${field}.timezone`) : calendarZone
  const start = normalizeTime(event.start, zone, event.allDay, `${field}.start`)
  const allDay = start.kind === 'date'

  let end: TimeValue | undefined
  let durationSeconds: number | undefined
  if (event.end !== undefined && event.durationMinutes !== undefined) {
    throw invalidInput(field, 'has both end and durationMinutes. Give one of them.')
  }
  if (event.end !== undefined) {
    end = normalizeTime(event.end, zone, allDay, `${field}.end`)
    if (end.kind !== start.kind) {
      throw invalidInput(
        `${field}.end`,
        'must take the same form as start (both all-day dates, or both date-times).',
      )
    }
    if (comparable(end) <= comparable(start)) {
      throw invalidInput(
        `${field}.end`,
        allDay
          ? 'must be after start. All-day ends are EXCLUSIVE: a one-day event on 2026-05-01 has end "2026-05-02" (or no end).'
          : 'must be after start.',
      )
    }
  }
  if (event.durationMinutes !== undefined) {
    const minutes = requireNumber(event.durationMinutes, `${field}.durationMinutes`)
    durationSeconds = Math.round(minutes * 60)
    if (durationSeconds < 0) throw invalidInput(`${field}.durationMinutes`, 'cannot be negative.')
    if (allDay && (durationSeconds === 0 || durationSeconds % 86_400 !== 0)) {
      throw invalidInput(
        `${field}.durationMinutes`,
        'must be whole days (a multiple of 1440) for an all-day event.',
      )
    }
  }

  let rrule: string | undefined
  let untilYear: number | undefined
  if (event.rrule !== undefined) {
    const rule = validateRRule(event.rrule, `${field}.rrule`)
    rrule = rule.value
    if (rule.until) {
      const untilIsDate = rule.until.length === 8
      const untilIsUtc = rule.until.endsWith('Z')
      const ok =
        start.kind === 'date'
          ? untilIsDate
          : start.kind === 'floating'
            ? !untilIsDate && !untilIsUtc
            : untilIsUtc
      if (!ok) {
        const expected =
          start.kind === 'date'
            ? 'a date (YYYYMMDD), because the event is all-day'
            : start.kind === 'floating'
              ? 'a local date-time without Z (YYYYMMDDTHHMMSS), because start is floating'
              : 'a UTC date-time (YYYYMMDDTHHMMSSZ), because start is an instant or has a time zone'
        throw invalidInput(`${field}.rrule`, `UNTIL must be ${expected}.`)
      }
      untilYear = Number(rule.until.slice(0, 4))
    }
  }

  const lines = [
    'BEGIN:VEVENT',
    formatContentLine('UID', escapeText(uid)),
    formatContentLine(
      'DTSTAMP',
      formatUtc(
        event.stamp === undefined
          ? requireDate(ctx.now(), 'now()')
          : requireDate(event.stamp, `${field}.stamp`),
      ),
    ),
    timeLine('DTSTART', start),
  ]
  if (end) lines.push(timeLine('DTEND', end))
  if (durationSeconds !== undefined)
    lines.push(formatContentLine('DURATION', formatDuration(durationSeconds)))
  if (summary) lines.push(formatContentLine('SUMMARY', escapeText(summary)))
  if (event.description !== undefined) {
    lines.push(
      formatContentLine(
        'DESCRIPTION',
        escapeText(requireString(event.description, `${field}.description`)),
      ),
    )
  }
  if (event.location !== undefined) {
    lines.push(
      formatContentLine('LOCATION', escapeText(requireString(event.location, `${field}.location`))),
    )
  }
  if (event.url !== undefined) {
    const url = requireString(event.url, `${field}.url`)
    assertNoControlChars(url, `${field}.url`)
    if (!isAbsoluteUrl(url)) {
      throw invalidInput(
        `${field}.url`,
        'must be an absolute URL without spaces, such as "https://example.com/events/42".',
      )
    }
    lines.push(formatContentLine('URL', url))
  }

  let organizerAddress: string | undefined
  if (event.organizer !== undefined) {
    if (!event.organizer || typeof event.organizer !== 'object') {
      throw invalidInput(`${field}.organizer`, 'must be an object with an email.')
    }
    organizerAddress = calAddress(event.organizer.email, `${field}.organizer.email`)
    lines.push(
      formatContentLine(
        'ORGANIZER',
        organizerAddress,
        cnParam(event.organizer.name, `${field}.organizer.name`),
      ),
    )
  }
  if (event.attendees !== undefined) {
    if (!Array.isArray(event.attendees))
      throw invalidInput(`${field}.attendees`, 'must be an array.')
    event.attendees.forEach((attendee, i) =>
      lines.push(attendeeLine(attendee, `${field}.attendees[${i}]`)),
    )
  }

  if (method === 'CANCEL') lines.push(formatContentLine('STATUS', 'CANCELLED'))
  else if (event.status !== undefined) {
    lines.push(formatContentLine('STATUS', requireOneOf(event.status, STATUSES, `${field}.status`)))
  }
  if (event.sequence !== undefined) {
    const sequence = requireNumber(event.sequence, `${field}.sequence`)
    if (!Number.isInteger(sequence) || sequence < 0 || sequence > MAX_SEQUENCE) {
      throw invalidInput(`${field}.sequence`, 'must be a whole number of 0 or more.')
    }
    lines.push(formatContentLine('SEQUENCE', String(sequence)))
  }
  if (rrule) lines.push(formatContentLine('RRULE', rrule))
  if (event.categories !== undefined) {
    if (!Array.isArray(event.categories))
      throw invalidInput(`${field}.categories`, 'must be an array of strings.')
    const categories = event.categories
      .map((category, i) => requireString(category, `${field}.categories[${i}]`))
      .filter((category) => category.length > 0)
    if (categories.length > 0)
      lines.push(formatContentLine('CATEGORIES', categories.map(escapeText).join(',')))
  }
  if (event.created !== undefined) {
    lines.push(
      formatContentLine('CREATED', formatUtc(requireDate(event.created, `${field}.created`))),
    )
  }
  if (event.lastModified !== undefined) {
    lines.push(
      formatContentLine(
        'LAST-MODIFIED',
        formatUtc(requireDate(event.lastModified, `${field}.lastModified`)),
      ),
    )
  }
  if (event.alarms !== undefined) {
    if (!Array.isArray(event.alarms)) throw invalidInput(`${field}.alarms`, 'must be an array.')
    event.alarms.forEach((alarm, i) =>
      lines.push(...alarmLines(alarm, event, organizerAddress, `${field}.alarms[${i}]`)),
    )
  }
  lines.push('END:VEVENT')

  if (start.kind !== 'zoned') return { uid, lines }
  const tz = start.tz
  const startYear = utcYearOf(start, tz)
  let lastYear = end
    ? utcYearOf(end, tz)
    : wallFromUtc(zonedToInstant(start.wall, tz) + (durationSeconds ?? 0) * 1000).year
  if (rrule)
    lastYear = Math.max(
      lastYear,
      Math.min(untilYear ?? Infinity, startYear + RECURRENCE_COVER_YEARS),
    )
  const years: number[] = []
  for (let year = startYear - 1; year <= lastYear; year++) years.push(year)
  return { uid, lines, zone: { tz, years } }
}

/**
 * Checks the iTIP (RFC 5546) shape of a scheduling message.
 *
 * @param method - The method.
 * @param events - The events.
 * @param eventField - Input path of event `i`.
 * @throws {ICalendarError} When the message cannot be a valid iTIP object.
 */
const checkItip = (
  method: ICalMethod,
  events: ICalEvent[],
  eventField: (i: number) => string,
): void => {
  if (method === 'PUBLISH') return
  if (events.length !== 1) {
    throw invalidInput(
      'events',
      `a ${method} carries exactly one event (got ${events.length}). Send one message per meeting.`,
    )
  }
  const field = eventField(0)
  const event = events[0]!
  if (!event || typeof event !== 'object') return
  if (!event.organizer) {
    throw invalidInput(
      `${field}.organizer`,
      `is required for METHOD:${method} — set it to the sender's address.`,
    )
  }
  const attendees = Array.isArray(event.attendees) ? event.attendees : []
  if (method === 'REPLY') {
    if (attendees.length !== 1 || !attendees[0]?.partstat) {
      throw invalidInput(
        `${field}.attendees`,
        'a REPLY carries exactly one attendee (the one replying) with its partstat.',
      )
    }
  } else if (attendees.length === 0) {
    throw invalidInput(`${field}.attendees`, `a ${method} needs at least one attendee.`)
  }
}

/**
 * Generates an RFC 5545 calendar.
 *
 * @param calendar - Calendar properties and events.
 * @param ctx - Provider settings.
 * @param eventField - Input path of event `i` (for error messages).
 * @returns The `.ics` text with CRLF line endings.
 * @throws {ICalendarError} When the calendar or an event is invalid.
 */
export const generateCalendar = (
  calendar: ICalCalendarOptions,
  ctx: GenerateContext,
  eventField: (i: number) => string = (i) => `events[${i}]`,
): string => {
  if (!calendar || typeof calendar !== 'object')
    throw invalidInput('calendar', 'must be an object with an events array.')
  if (!Array.isArray(calendar.events)) throw invalidInput('events', 'must be an array of events.')
  const method =
    calendar.method === undefined
      ? undefined
      : requireOneOf<ICalMethod>(calendar.method, METHODS, 'method')
  if (method) checkItip(method, calendar.events, eventField)
  const calendarZone =
    calendar.timezone === undefined ? undefined : requireZone(calendar.timezone, 'timezone')

  const prepared = calendar.events.map((event, i) =>
    prepareEvent(event, eventField(i), calendarZone, method, ctx),
  )
  const seen = new Map<string, number>()
  prepared.forEach(({ uid }, i) => {
    const first = seen.get(uid)
    if (first !== undefined) {
      throw invalidInput(
        `${eventField(i)}.uid`,
        `duplicates ${eventField(first)}.uid. Every event needs its own uid — calendar apps keep only one event per uid.`,
      )
    }
    seen.set(uid, i)
  })

  const zoneYears = new Map<string, Set<number>>()
  for (const { zone } of prepared) {
    if (!zone) continue
    const years = zoneYears.get(zone.tz) ?? new Set<number>()
    for (const year of zone.years) years.add(year)
    if (years.size > MAX_ZONE_YEARS) {
      throw invalidInput(
        'events',
        `times in ${zone.tz} span more than ${MAX_ZONE_YEARS} different years.`,
      )
    }
    zoneYears.set(zone.tz, years)
  }

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    formatContentLine(
      'PRODID',
      escapeText(
        calendar.prodId === undefined ? ctx.prodId : requireString(calendar.prodId, 'prodId'),
      ),
    ),
    'CALSCALE:GREGORIAN',
  ]
  if (method) lines.push(`METHOD:${method}`)
  if (calendar.name !== undefined) {
    const name = escapeText(requireString(calendar.name, 'name'))
    lines.push(formatContentLine('NAME', name), formatContentLine('X-WR-CALNAME', name))
  }
  if (calendar.description !== undefined) {
    const description = escapeText(requireString(calendar.description, 'description'))
    lines.push(
      formatContentLine('DESCRIPTION', description),
      formatContentLine('X-WR-CALDESC', description),
    )
  }
  if (calendarZone) {
    lines.push(
      formatContentLine('X-WR-TIMEZONE', calendarZone.kind === 'utc' ? 'UTC' : calendarZone.tz),
    )
  }
  if (calendar.refreshIntervalMinutes !== undefined) {
    const minutes = requireNumber(calendar.refreshIntervalMinutes, 'refreshIntervalMinutes')
    const seconds = Math.round(minutes * 60)
    if (seconds < 60) throw invalidInput('refreshIntervalMinutes', 'must be at least 1 minute.')
    const duration = formatDuration(seconds)
    lines.push(
      formatContentLine('REFRESH-INTERVAL', duration, [['VALUE', 'DURATION']]),
      formatContentLine('X-PUBLISHED-TTL', duration),
    )
  }
  for (const [tz, years] of zoneYears) lines.push(...buildVTimezone(tz, [...years]))
  for (const event of prepared) lines.push(...event.lines)
  lines.push('END:VCALENDAR')
  return lines.join(CRLF) + CRLF
}

/**
 * Generates an iTIP invitation (`REQUEST`) or cancellation (`CANCEL`) for
 * one event. Attendees default to `ROLE=REQ-PARTICIPANT`,
 * `PARTSTAT=NEEDS-ACTION` and `RSVP=TRUE` on a request, and `sequence`
 * defaults to `0`.
 *
 * @param event - The meeting.
 * @param method - `'REQUEST'` or `'CANCEL'`.
 * @param ctx - Provider settings.
 * @returns The `.ics` text with CRLF line endings.
 * @throws {ICalendarError} When the method or event is invalid.
 */
export const generateInviteText = (
  event: ICalEvent,
  method: unknown,
  ctx: GenerateContext,
): string => {
  const itipMethod = requireOneOf<'REQUEST' | 'CANCEL'>(method, ['REQUEST', 'CANCEL'], 'method')
  if (!event || typeof event !== 'object') throw invalidInput('event', 'must be an event object.')
  const attendees =
    itipMethod === 'REQUEST' && Array.isArray(event.attendees)
      ? event.attendees.map((attendee): ICalAttendee =>
          attendee && typeof attendee === 'object'
            ? {
                ...attendee,
                role: attendee.role ?? 'REQ-PARTICIPANT',
                partstat: attendee.partstat ?? 'NEEDS-ACTION',
                rsvp: attendee.rsvp ?? true,
              }
            : attendee,
        )
      : event.attendees
  const invite: ICalEvent = { ...event, sequence: event.sequence ?? 0 }
  if (attendees !== undefined) invite.attendees = attendees
  return generateCalendar({ method: itipMethod, events: [invite] }, ctx, () => 'event')
}
