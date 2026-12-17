/**
 * Lenient RFC 5545 parser: reads the `.ics` that Google Calendar, Outlook /
 * Exchange, Apple Calendar and other apps write.
 *
 * @module
 */

import { createHash } from 'node:crypto'

import type {
  ICalAlarm,
  ICalAttendee,
  ICalEvent,
  ICalEventStatus,
  ICalMethod,
  ICalParsedCalendar,
} from '@molecule/api-icalendar'

import { type ContentLine, parseContentLine } from './content-line.js'
import {
  dateMs,
  formatDate,
  formatUtc,
  formatWall,
  isoDate,
  isoWall,
  parseDuration,
  parseICalDate,
  parseICalDateTime,
  type TimeValue,
  wallInZone,
  wallMs,
  type WallTime,
  wallToInstant,
  zonedToInstant,
} from './datetime.js'
import { ICalendarError } from './errors.js'
import { unfoldLines } from './fold.js'
import { MAX_SEQUENCE } from './generate.js'
import { type ValidatedRRule, validateRRule } from './rrule.js'
import {
  isAbsoluteUrl,
  isEmailAddress,
  splitTextList,
  stripControlChars,
  unescapeText,
} from './text.js'
import { resolveZoneName } from './timezones.js'
import { type CompiledZone, compileVTimezone } from './vtimezone-eval.js'

/** A component read from the text, with its nested components. */
interface Component {
  /** Upper-cased component name (`VEVENT`). */
  name: string
  /** Its own properties, in file order. */
  props: ContentLine[]
  /** Nested components, in file order. */
  children: Component[]
}

/** How a parsed `TZID` resolves. */
type ParsedZone =
  { kind: 'utc' } | { kind: 'iana'; tz: string } | { kind: 'custom'; zone: CompiledZone }

const METHODS: readonly string[] = ['PUBLISH', 'REQUEST', 'REPLY', 'CANCEL']
const STATUSES: readonly string[] = ['TENTATIVE', 'CONFIRMED', 'CANCELLED']
const ROLES: readonly string[] = ['REQ-PARTICIPANT', 'OPT-PARTICIPANT', 'CHAIR', 'NON-PARTICIPANT']
const PARTSTATS: readonly string[] = ['NEEDS-ACTION', 'ACCEPTED', 'DECLINED', 'TENTATIVE']

/**
 * Builds the component tree. `BEGIN`/`END` names are matched
 * case-insensitively; an `END` with no open match is ignored, and components
 * still open at the end of the text are kept as they are.
 *
 * @param lines - Unfolded content lines.
 * @returns The top-level components.
 */
const buildTree = (lines: string[]): Component[] => {
  const roots: Component[] = []
  const stack: Component[] = []
  for (const line of lines) {
    const parsed = parseContentLine(line)
    if (!parsed) continue
    if (parsed.name === 'BEGIN') {
      const component: Component = {
        name: parsed.value.trim().toUpperCase(),
        props: [],
        children: [],
      }
      const parent = stack[stack.length - 1]
      if (parent) parent.children.push(component)
      else roots.push(component)
      stack.push(component)
    } else if (parsed.name === 'END') {
      const name = parsed.value.trim().toUpperCase()
      const index = stack.map((component) => component.name).lastIndexOf(name)
      if (index >= 0) stack.length = index
    } else {
      stack[stack.length - 1]?.props.push(parsed)
    }
  }
  return roots
}

/**
 * The first property with a name.
 *
 * @param component - The component.
 * @param name - Upper-cased property name.
 * @returns The property, or `undefined`.
 */
const prop = (component: Component, name: string): ContentLine | undefined =>
  component.props.find((line) => line.name === name)

/**
 * A TEXT property's unescaped value.
 *
 * @param component - The component.
 * @param name - Upper-cased property name.
 * @returns The text, or `undefined` when absent.
 */
const text = (component: Component, name: string): string | undefined => {
  const line = prop(component, name)
  return line ? unescapeText(line.value) : undefined
}

/**
 * The first value of a parameter, upper-cased.
 *
 * @param line - The property.
 * @param name - Upper-cased parameter name.
 * @returns The value, or `undefined`.
 */
const upperParam = (line: ContentLine, name: string): string | undefined =>
  line.params[name]?.[0]?.trim().toUpperCase()

/**
 * Turns `-0` into `0` so parsed numbers compare equal to the ones written.
 *
 * @param value - A number.
 * @returns The same number, never `-0`.
 */
const noNegativeZero = (value: number): number => (value === 0 ? 0 : value)

/** Per-parse time-zone context. */
class ZoneContext {
  private readonly cache = new Map<string, ParsedZone | null>()

  /**
   * Creates the context.
   *
   * @param vtimezones - The file's `VTIMEZONE` components by `TZID`.
   * @param defaultZone - The calendar's `X-WR-TIMEZONE`, for floating times.
   */
  constructor(
    private readonly vtimezones: Map<string, Component>,
    readonly defaultZone: ParsedZone | undefined,
  ) {}

  /**
   * Resolves a `TZID`: UTC aliases, IANA names (also inside global ids),
   * Windows names, then the file's own `VTIMEZONE` definition.
   *
   * @param tzid - The `TZID` parameter value.
   * @returns The zone, or `undefined` (the time is then floating).
   */
  resolve(tzid: string): ParsedZone | undefined {
    const cached = this.cache.get(tzid)
    if (cached !== undefined) return cached ?? undefined
    let zone: ParsedZone | undefined = resolveZoneName(tzid)
    if (!zone) {
      const definition = this.vtimezones.get(tzid) ?? this.vtimezones.get(tzid.trim())
      const compiled =
        definition &&
        compileVTimezone(
          definition.children
            .filter((child) => child.name === 'STANDARD' || child.name === 'DAYLIGHT')
            .map((child) => child.props),
        )
      if (compiled) zone = { kind: 'custom', zone: compiled }
    }
    this.cache.set(tzid, zone ?? null)
    return zone
  }
}

/**
 * Applies a zone to a wall time.
 *
 * @param wall - The wall time.
 * @param zone - The zone, if any.
 * @returns The time value (floating without a zone).
 */
const inZone = (wall: Parameters<typeof wallMs>[0], zone: ParsedZone | undefined): TimeValue => {
  if (!zone) return { kind: 'floating', wall }
  if (zone.kind === 'utc') return { kind: 'utc', ms: wallMs(wall) }
  if (zone.kind === 'iana') return { kind: 'zoned', wall, tz: zone.tz }
  return { kind: 'utc', ms: wallToInstant(wall, zone.zone.offsetAt) }
}

/**
 * Reads a DATE or DATE-TIME property.
 *
 * @param line - The property.
 * @param zones - The parse's zone context.
 * @param useDefaultZone - Whether floating times take the calendar's zone.
 * @returns The time value, or `undefined` when malformed.
 */
const readTime = (
  line: ContentLine,
  zones: ZoneContext,
  useDefaultZone: boolean,
): TimeValue | undefined => {
  const raw = line.value.trim()
  if (upperParam(line, 'VALUE') === 'DATE' || /^\d{8}$/.test(raw)) {
    const date = parseICalDate(raw)
    return date && { kind: 'date', date }
  }
  const dateTime = parseICalDateTime(raw)
  if (!dateTime) return undefined
  if (dateTime.utc) return { kind: 'utc', ms: wallMs(dateTime.wall) }
  const tzid = line.params.TZID?.[0]
  if (tzid !== undefined) return inZone(dateTime.wall, zones.resolve(tzid))
  return inZone(dateTime.wall, useDefaultZone ? zones.defaultZone : undefined)
}

/**
 * The instant of a time value, when it has one.
 *
 * @param value - The time value.
 * @returns Milliseconds, or `undefined` for floating times and dates.
 */
const instantOf = (value: TimeValue): number | undefined => {
  if (value.kind === 'utc') return value.ms
  if (value.kind === 'zoned') return zonedToInstant(value.wall, value.tz)
  return undefined
}

/**
 * Reads a property that should be a UTC timestamp (`DTSTAMP`, `CREATED`,
 * `LAST-MODIFIED`); a floating value is read as UTC.
 *
 * @param line - The property.
 * @param zones - The parse's zone context.
 * @returns The Date, or `undefined`.
 */
const readTimestamp = (line: ContentLine | undefined, zones: ZoneContext): Date | undefined => {
  const value = line && readTime(line, zones, false)
  if (!value) return undefined
  if (value.kind === 'date') return new Date(dateMs(value.date))
  if (value.kind === 'floating') return new Date(wallMs(value.wall))
  return new Date(instantOf(value)!)
}

/**
 * Brings an end time into the start's form (one event has one zone); an end
 * that cannot be related to the start is dropped.
 *
 * @param start - The start.
 * @param end - The end.
 * @returns The aligned end, or `undefined`.
 */
const alignEnd = (start: TimeValue, end: TimeValue): TimeValue | undefined => {
  if (start.kind === 'date') return end.kind === 'date' ? end : undefined
  if (end.kind === 'date') return undefined
  if (start.kind === 'utc') {
    return { kind: 'utc', ms: end.kind === 'floating' ? wallMs(end.wall) : instantOf(end)! }
  }
  if (start.kind === 'zoned') {
    if (end.kind === 'floating') return { kind: 'zoned', wall: end.wall, tz: start.tz }
    if (end.kind === 'zoned' && end.tz === start.tz) return end
    return { kind: 'zoned', wall: wallInZone(instantOf(end)!, start.tz), tz: start.tz }
  }
  if (end.kind === 'floating') return end
  return end.kind === 'zoned' ? { kind: 'floating', wall: end.wall } : undefined
}

/**
 * A comparable number for a time value.
 *
 * @param value - The time value.
 * @returns Milliseconds (wall times and dates read as UTC).
 */
const comparable = (value: TimeValue): number => {
  if (value.kind === 'utc') return value.ms
  if (value.kind === 'date') return dateMs(value.date)
  return wallMs(value.wall)
}

/**
 * Writes a time value into an event's `start` / `end` form.
 *
 * @param value - The time value.
 * @returns A `Date` for instants, else an ISO string.
 */
const toEventTime = (value: TimeValue): Date | string => {
  if (value.kind === 'utc') return new Date(value.ms)
  if (value.kind === 'date') return isoDate(value.date)
  return isoWall(value.wall)
}

/**
 * Reads an `ORGANIZER` / `ATTENDEE` address.
 *
 * @param line - The property.
 * @returns Email and display name, or `undefined` when it is not an email
 *   address `generate()` could write back.
 */
const readAddress = (line: ContentLine): { email: string; name?: string } | undefined => {
  const email = line.value.trim().replace(/^mailto:/i, '')
  if (!isEmailAddress(email)) return undefined
  const name = line.params.CN?.[0]?.trim()
  return name ? { email, name } : { email }
}

/**
 * Reads one `VALARM`. `AUDIO` reminders come back as `DISPLAY`, and so do
 * `EMAIL` reminders on an event without an organizer (an `EMAIL` reminder is
 * mailed to the organizer, and `generate()` refuses one without).
 *
 * @param alarm - The component.
 * @param start - The event start.
 * @param durationSeconds - The event's length.
 * @param hasOrganizer - Whether the event has an organizer.
 * @param zones - The parse's zone context.
 * @returns The alarm, or `undefined` when unsupported (ACTION:NONE, a trigger
 *   that cannot be related to the start).
 */
const readAlarm = (
  alarm: Component,
  start: TimeValue,
  durationSeconds: number,
  hasOrganizer: boolean,
  zones: ZoneContext,
): ICalAlarm | undefined => {
  const actionValue = prop(alarm, 'ACTION')?.value.trim().toUpperCase()
  const action =
    actionValue === 'EMAIL'
      ? hasOrganizer
        ? 'EMAIL'
        : 'DISPLAY'
      : actionValue === 'DISPLAY' || actionValue === 'AUDIO'
        ? 'DISPLAY'
        : undefined
  const trigger = prop(alarm, 'TRIGGER')
  if (!action || !trigger) return undefined

  let minutesBefore: number | undefined
  const absolute =
    upperParam(trigger, 'VALUE') === 'DATE-TIME' || /^\d{8}T/i.test(trigger.value.trim())
  if (absolute) {
    const at = readTime(trigger, zones, false)
    const startMs = instantOf(start)
    const atMs = at && instantOf(at)
    if (startMs !== undefined && atMs !== undefined) minutesBefore = (startMs - atMs) / 60_000
  } else {
    const offset = parseDuration(trigger.value)
    if (offset !== undefined) {
      if (upperParam(trigger, 'RELATED') === 'END') {
        minutesBefore = -(durationSeconds + offset) / 60
      } else {
        minutesBefore = -offset / 60
      }
    }
  }
  if (minutesBefore === undefined || !Number.isFinite(minutesBefore)) return undefined
  const description = text(alarm, 'DESCRIPTION')
  return {
    triggerMinutesBefore: noNegativeZero(minutesBefore),
    action,
    ...(description ? { description } : {}),
  }
}

/**
 * Writes a rule's `UNTIL` in the form its event's start needs — a date for
 * all-day events, UTC for instants and zoned times, a local date-time for
 * floating times — because producers often write another form (a UTC time
 * on an all-day series, a date on a timed one). A date on a timed series
 * means the end of that day in the start's zone; a UTC time on an all-day
 * series means its UTC date.
 *
 * @param until - The validated `UNTIL` value.
 * @param start - The event start.
 * @returns The `UNTIL` value in the start's form.
 */
const untilInStartForm = (until: string, start: TimeValue): string => {
  const dateTime = until.length > 8 ? parseICalDateTime(until) : undefined
  const date = parseICalDate(until.slice(0, 8))!
  if (start.kind === 'date') return formatDate(date)
  const wall: WallTime = dateTime?.wall ?? { ...date, hour: 23, minute: 59, second: 59 }
  if (start.kind === 'floating') return formatWall(wall)
  if (dateTime?.utc) return `${formatWall(wall)}Z`
  return formatUtc(start.kind === 'zoned' ? zonedToInstant(wall, start.tz) : wallMs(wall))
}

/**
 * Reads an `RRULE` into the form `generate()` writes: validated, upper-cased,
 * with `UNTIL` in the start's form. A rule `generate()` would refuse
 * (unknown parts, malformed values) is dropped, like any property the bond
 * cannot represent.
 *
 * @param value - The `RRULE` value.
 * @param start - The event start.
 * @returns The rule, or `undefined` when it is not one the bond can write.
 */
const readRRule = (value: string, start: TimeValue): string | undefined => {
  let rule: ValidatedRRule
  try {
    rule = validateRRule(value, 'rrule')
  } catch (_error) {
    return undefined
  }
  if (!rule.until) return rule.value
  return rule.value.replace(`UNTIL=${rule.until}`, `UNTIL=${untilInStartForm(rule.until, start)}`)
}

/**
 * A stable uid for an event that has none, from its content.
 *
 * @param component - The `VEVENT`.
 * @returns `missing-uid-<hash>`.
 */
const syntheticUid = (component: Component): string =>
  `missing-uid-${createHash('sha256').update(JSON.stringify(component.props)).digest('hex').slice(0, 32)}`

/**
 * Converts one `VEVENT` into an event `generate()` accepts back unchanged:
 * values the bond cannot write (a malformed url or address, an
 * out-of-range sequence, an unreadable rule, an end not after the start) are
 * left out instead of returned.
 *
 * @param component - The `VEVENT`.
 * @param zones - The parse's zone context.
 * @returns The event, or `undefined` when it has no readable `DTSTART`.
 */
const readEvent = (component: Component, zones: ZoneContext): ICalEvent | undefined => {
  const startLine = prop(component, 'DTSTART')
  const start = startLine && readTime(startLine, zones, true)
  if (!start) return undefined

  const uid = stripControlChars(text(component, 'UID') ?? '').trim()
  const event: ICalEvent = {
    uid: uid || syntheticUid(component),
    summary: text(component, 'SUMMARY') ?? '',
    start: toEventTime(start),
  }
  if (start.kind === 'date') event.allDay = true
  if (start.kind === 'zoned') event.timezone = start.tz

  let durationSeconds: number | undefined
  const endLine = prop(component, 'DTEND')
  const endValue = endLine && readTime(endLine, zones, true)
  const end = endValue && alignEnd(start, endValue)
  if (end && comparable(end) > comparable(start)) {
    event.end = toEventTime(end)
    const startMs = instantOf(start)
    const endMs = instantOf(end)
    durationSeconds =
      startMs !== undefined && endMs !== undefined
        ? (endMs - startMs) / 1000
        : (comparable(end) - comparable(start)) / 1000
  } else if (!endLine) {
    const duration = prop(component, 'DURATION')
    const seconds = duration && parseDuration(duration.value)
    // An all-day DURATION must be whole days (RFC 5545 §3.8.2.5); any other is ignored.
    const usable =
      seconds !== undefined &&
      (start.kind === 'date' ? seconds > 0 && seconds % 86_400 === 0 : seconds >= 0)
    if (usable) {
      durationSeconds = seconds
      event.durationMinutes = noNegativeZero(seconds / 60)
    }
  }
  // Without a usable end (none, or one not after the start), RFC 5545 §3.6.1
  // applies: an all-day event lasts one day, a timed event ends as it starts.
  durationSeconds ??= start.kind === 'date' ? 86_400 : 0

  const description = text(component, 'DESCRIPTION')
  if (description !== undefined) event.description = description
  const location = text(component, 'LOCATION')
  if (location !== undefined) event.location = location
  const url = prop(component, 'URL')?.value.trim()
  if (url && isAbsoluteUrl(url)) event.url = url

  const organizerLine = prop(component, 'ORGANIZER')
  const organizer = organizerLine && readAddress(organizerLine)
  if (organizer) event.organizer = organizer

  const attendees: ICalAttendee[] = []
  for (const line of component.props) {
    if (line.name !== 'ATTENDEE') continue
    const address = readAddress(line)
    if (!address) continue
    const attendee: ICalAttendee = { ...address }
    const role = upperParam(line, 'ROLE')
    if (role && ROLES.includes(role)) attendee.role = role as NonNullable<ICalAttendee['role']>
    const partstat = upperParam(line, 'PARTSTAT')
    if (partstat && PARTSTATS.includes(partstat)) {
      attendee.partstat = partstat as NonNullable<ICalAttendee['partstat']>
    }
    const rsvp = upperParam(line, 'RSVP')
    if (rsvp === 'TRUE' || rsvp === 'FALSE') attendee.rsvp = rsvp === 'TRUE'
    attendees.push(attendee)
  }
  if (attendees.length > 0) event.attendees = attendees

  const status = prop(component, 'STATUS')?.value.trim().toUpperCase()
  if (status && STATUSES.includes(status)) event.status = status as ICalEventStatus
  const sequence = prop(component, 'SEQUENCE')?.value.trim()
  if (sequence && /^\d{1,10}$/.test(sequence) && Number(sequence) <= MAX_SEQUENCE) {
    event.sequence = Number(sequence)
  }
  const rruleLine = prop(component, 'RRULE')
  const rrule = rruleLine && readRRule(rruleLine.value, start)
  if (rrule) event.rrule = rrule

  const categories = component.props
    .filter((line) => line.name === 'CATEGORIES')
    .flatMap((line) => splitTextList(line.value))
  if (categories.length > 0) event.categories = categories

  const alarms = component.children
    .filter((child) => child.name === 'VALARM')
    .map((child) => readAlarm(child, start, durationSeconds, organizer !== undefined, zones))
    .filter((alarm): alarm is ICalAlarm => alarm !== undefined)
  if (alarms.length > 0) event.alarms = alarms

  const created = readTimestamp(prop(component, 'CREATED'), zones)
  if (created) event.created = created
  const lastModified = readTimestamp(prop(component, 'LAST-MODIFIED'), zones)
  if (lastModified) event.lastModified = lastModified
  const stamp = readTimestamp(prop(component, 'DTSTAMP'), zones)
  if (stamp) event.stamp = stamp
  return event
}

/**
 * Parses iCalendar text into calendar properties and events. Calendar
 * properties come from the first `VCALENDAR`; events from all of them.
 *
 * @param ics - The text.
 * @returns The parsed calendar.
 * @throws {ICalendarError} When the input is not a string or holds no `VCALENDAR`.
 */
export const parseCalendar = (ics: string): ICalParsedCalendar => {
  if (typeof ics !== 'string') {
    throw new ICalendarError('invalid-ics', 'parse() needs the .ics file contents as a string.')
  }
  const calendars = buildTree(unfoldLines(ics)).filter(
    (component) => component.name === 'VCALENDAR',
  )
  const [first] = calendars
  if (!first) {
    throw new ICalendarError(
      'invalid-ics',
      'Not an iCalendar file: it contains no BEGIN:VCALENDAR.',
    )
  }

  const vtimezones = new Map<string, Component>()
  for (const calendar of calendars) {
    for (const child of calendar.children) {
      const tzid = child.name === 'VTIMEZONE' ? prop(child, 'TZID')?.value : undefined
      if (tzid === undefined) continue
      for (const key of [tzid, unescapeText(tzid), unescapeText(tzid).trim()]) {
        if (!vtimezones.has(key)) vtimezones.set(key, child)
      }
    }
  }
  const calendarZoneName = text(first, 'X-WR-TIMEZONE')?.trim()
  const zones = new ZoneContext(vtimezones, undefined)
  const defaultZone = calendarZoneName ? zones.resolve(calendarZoneName) : undefined
  const eventZones = new ZoneContext(vtimezones, defaultZone)

  const result: ICalParsedCalendar = { events: [] }
  const prodId = text(first, 'PRODID')
  if (prodId !== undefined) result.prodId = prodId
  const name = text(first, 'NAME') ?? text(first, 'X-WR-CALNAME')
  if (name !== undefined) result.name = name
  const method = prop(first, 'METHOD')?.value.trim().toUpperCase()
  if (method && METHODS.includes(method)) result.method = method as ICalMethod

  for (const calendar of calendars) {
    for (const child of calendar.children) {
      if (child.name !== 'VEVENT') continue
      const event = readEvent(child, eventZones)
      if (event) result.events.push(event)
    }
  }
  return result
}
