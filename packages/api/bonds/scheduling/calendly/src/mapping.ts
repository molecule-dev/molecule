/**
 * Mapping from Calendly API v2 response bodies to the `@molecule/api-scheduling`
 * types. Each mapper returns `undefined` for a body that is not what the
 * endpoint documents; the caller turns that into a reported
 * `CalendlyApiError`.
 *
 * @module
 */

import type {
  AvailabilitySlot,
  BookingAttendee,
  SchedulingBooking,
  SchedulingBookingStatus,
  SchedulingEventType,
} from '@molecule/api-scheduling'

import { isRecord, stringOf } from './client.js'
import { formatInZone } from './time.js'
import { CALENDLY_TRACKING_KEYS, uuidOf } from './validate.js'

/**
 * Whether a string is an absolute http(s) URL.
 * @param value - The string.
 * @returns `true` for an http(s) URL.
 */
const isHttpUrl = (value: string | undefined): value is string =>
  value !== undefined && /^https?:\/\/\S+$/i.test(value)

/**
 * The last path segment of a URL (`https://calendly.com/acme/intro-call` → `intro-call`).
 * @param url - The URL.
 * @returns The segment, or `undefined` when the URL has none.
 */
const lastPathSegment = (url: string | undefined): string | undefined => {
  if (!isHttpUrl(url)) return undefined
  const segment = url
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .split('/')
    .pop()
  return segment && !segment.includes(':') ? segment : undefined
}

/**
 * Maps one Calendly event type (`EventType`).
 * @param value - The event type object.
 * @returns The core event type, or `undefined` when a required field is missing.
 */
const mapEventType = (value: unknown): SchedulingEventType | undefined => {
  if (!isRecord(value)) return undefined
  const id = uuidOf(stringOf(value, 'uri'), 'event_types')
  const schedulingUrl = stringOf(value, 'scheduling_url')
  const slug = stringOf(value, 'slug') ?? lastPathSegment(schedulingUrl)
  const lengthMinutes = value.duration
  if (!id || !slug || typeof lengthMinutes !== 'number' || !(lengthMinutes > 0)) return undefined
  const description = stringOf(value, 'description_plain')
  return {
    id,
    slug,
    title: stringOf(value, 'name') ?? slug,
    ...(description ? { description } : {}),
    lengthMinutes,
    hidden: value.secret === true,
    ...(isHttpUrl(schedulingUrl) ? { bookingUrl: schedulingUrl } : {}),
  }
}

/**
 * Maps a list of Calendly event types.
 * @param items - The collection items of every page.
 * @returns The core event types, or `undefined` when an item is not an event type.
 */
export const mapEventTypes = (items: unknown[]): SchedulingEventType[] | undefined => {
  const eventTypes = items.map(mapEventType)
  return eventTypes.some((eventType) => eventType === undefined)
    ? undefined
    : (eventTypes as SchedulingEventType[])
}

/** A bookable start time, with its instant for ordering and de-duplication. */
export interface TimedSlot {
  /** The start instant, in epoch milliseconds. */
  ms: number
  /** The slot as the core returns it. */
  slot: AvailabilitySlot
}

/**
 * Maps Calendly's available times (`{ collection: [{ status, start_time, … }] }`),
 * keeping only `available` entries, with each start expressed in `timeZone`.
 * @param body - The response body.
 * @param timeZone - The zone to express slot starts in.
 * @returns The slots, or `undefined` when the body is not a list of available times.
 */
export const mapAvailableTimes = (body: unknown, timeZone: string): TimedSlot[] | undefined => {
  const collection = isRecord(body) ? body.collection : undefined
  if (!Array.isArray(collection)) return undefined
  const slots: TimedSlot[] = []
  for (const item of collection) {
    if (!isRecord(item)) return undefined
    const ms = Date.parse(stringOf(item, 'start_time') ?? '')
    if (!Number.isFinite(ms)) return undefined
    if (item.status !== undefined && item.status !== 'available') continue
    slots.push({ ms, slot: { start: formatInZone(ms, timeZone) } })
  }
  return slots
}

/**
 * Maps one Calendly invitee to a core attendee.
 * @param invitee - The Calendly invitee.
 * @returns The core attendee, or `undefined` when it has no name or email.
 */
const mapAttendee = (invitee: Record<string, unknown>): BookingAttendee | undefined => {
  const email = stringOf(invitee, 'email')
  const fullName = [stringOf(invitee, 'first_name'), stringOf(invitee, 'last_name')]
    .filter((part) => part !== undefined)
    .join(' ')
  const name = stringOf(invitee, 'name') ?? (fullName || undefined)
  if (!name || !email) return undefined
  const phoneNumber = stringOf(invitee, 'text_reminder_number')
  return {
    name,
    email,
    timeZone: stringOf(invitee, 'timezone') ?? 'UTC',
    ...(phoneNumber ? { phoneNumber } : {}),
  }
}

/**
 * Maps a Calendly scheduled event's state to the core status.
 *
 * - `active` → `'accepted'` (Calendly has no host confirmation step).
 * - `canceled` → `'rescheduled'` when an invitee moved it (`rescheduled: true`),
 *   else `'cancelled'`.
 * - Any status Calendly adds later → `'pending'`, never `'accepted'`, so an
 *   unknown state is never mistaken for a confirmed meeting.
 * @param event - The Calendly scheduled event.
 * @param invitees - Its invitees.
 * @returns The core status.
 */
export const mapStatus = (
  event: Record<string, unknown>,
  invitees: Record<string, unknown>[],
): SchedulingBookingStatus => {
  switch (event.status) {
    case 'active':
      return 'accepted'
    case 'canceled':
      return invitees.some((invitee) => invitee.rescheduled === true) ? 'rescheduled' : 'cancelled'
    default:
      return 'pending'
  }
}

/**
 * Reads the booker's tracking fields (the earliest invitee's) as metadata.
 * @param invitees - The invitees, earliest first.
 * @returns The set tracking fields, or `undefined` when none is set.
 */
const mapMetadata = (invitees: Record<string, unknown>[]): Record<string, string> | undefined => {
  const tracking = invitees[0]?.tracking
  const metadata: Record<string, string> = {}
  for (const key of CALENDLY_TRACKING_KEYS) {
    const value = stringOf(tracking, key)
    if (value !== undefined) metadata[key] = value
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined
}

/**
 * Maps a Calendly scheduled event and its invitees to a core booking. The
 * attendees are the invitees still booked (every invitee once the event is
 * cancelled), earliest first.
 * @param event - The scheduled event (`GET /scheduled_events/{uuid}` resource).
 * @param inviteeItems - Its invitees (`GET /scheduled_events/{uuid}/invitees`), earliest first.
 * @returns The core booking, or `undefined` when a required field is missing.
 */
export const mapBooking = (
  event: Record<string, unknown>,
  inviteeItems: unknown[],
): SchedulingBooking | undefined => {
  const uid = uuidOf(stringOf(event, 'uri'), 'scheduled_events')
  const start = stringOf(event, 'start_time')
  const end = stringOf(event, 'end_time')
  if (!uid || !start || !end) return undefined

  const invitees = inviteeItems.filter(isRecord)
  const current =
    event.status === 'active' ? invitees.filter((invitee) => invitee.status === 'active') : invitees
  const attendees = current.map(mapAttendee).filter((attendee) => attendee !== undefined)
  const eventTypeId = uuidOf(stringOf(event, 'event_type'), 'event_types')
  const meetingUrl = [
    stringOf(event.location, 'join_url'),
    stringOf(event.location, 'location'),
  ].find(isHttpUrl)
  const metadata = mapMetadata(current.length > 0 ? current : invitees)

  return {
    id: uid,
    uid,
    title: stringOf(event, 'name') ?? '',
    status: mapStatus(event, invitees),
    start,
    end,
    ...(eventTypeId ? { eventTypeId } : {}),
    ...(meetingUrl ? { meetingUrl } : {}),
    attendees,
    ...(metadata ? { metadata } : {}),
  }
}
