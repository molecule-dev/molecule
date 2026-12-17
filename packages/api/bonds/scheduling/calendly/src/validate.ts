/**
 * Input validation and conversion for Calendly requests. Every check runs
 * BEFORE a request is sent and throws a `TypeError` that names the field and
 * the fix, so a bad call never reaches Calendly as a vague 400.
 *
 * @module
 */

import type { BookingAttendee } from '@molecule/api-scheduling'

import { CALENDLY_DEFAULT_BASE_URL } from './client.js'
import { zonedDayStart } from './time.js'

/** An ISO 8601 date-time with an explicit `Z` or `±hh:mm` offset. */
const DATE_TIME_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i

/** A calendar date (`YYYY-MM-DD`). */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/**
 * A Calendly resource uuid: upper-case letters and digits (Calendly's form,
 * e.g. `AAAAAAAAAAAAAAAA`). Lower-case text is refused so a slug
 * (`intro-call`, `30min`) is never taken for an id.
 */
const CALENDLY_UUID = /^[A-Z0-9_-]{1,64}$/

/** A standard 8-4-4-4-12 hex UUID, accepted as well in either case. */
const STANDARD_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Whether a string is a Calendly resource uuid.
 * @param value - The candidate.
 * @returns `true` for a Calendly uuid or a standard UUID.
 */
const isUuid = (value: string): boolean => CALENDLY_UUID.test(value) || STANDARD_UUID.test(value)

/** The most guest emails Calendly takes on one booking (`event_guests`). */
export const CALENDLY_MAX_GUESTS = 10

/** The tracking fields Calendly stores with an invitee — the only metadata it keeps. */
export const CALENDLY_TRACKING_KEYS = [
  'utm_campaign',
  'utm_source',
  'utm_medium',
  'utm_content',
  'utm_term',
  'salesforce_uuid',
] as const

/** A metadata key Calendly stores (one of {@link CALENDLY_TRACKING_KEYS}). */
export type CalendlyTrackingKey = (typeof CALENDLY_TRACKING_KEYS)[number]

/**
 * Calendly's booking location kinds. `physical` and `custom` book the text
 * the organizer configured on the event type; `outbound_call` is the host
 * calling the attendee's phone; the rest need no text.
 */
export const CALENDLY_LOCATION_KINDS = [
  'physical',
  'custom',
  'outbound_call',
  'inbound_call',
  'zoom_conference',
  'google_conference',
  'microsoft_teams_conference',
  'webex_conference',
  'gotomeeting_conference',
] as const

/** One of {@link CALENDLY_LOCATION_KINDS}. */
export type CalendlyLocationKind = (typeof CALENDLY_LOCATION_KINDS)[number]

/**
 * What a caller's `location` asks for: one of Calendly's kinds, or the
 * attendee's own text (`ask_invitee`).
 */
export type CalendlyLocationRequest =
  { kind: CalendlyLocationKind } | { kind: 'ask_invitee'; location: string }

/**
 * Reads the uuid out of a Calendly resource reference: a bare uuid, or a
 * resource URI such as `https://api.calendly.com/event_types/AAAA` (only the
 * uuid is used — the request always goes to the configured base URL).
 * @param value - The caller's id, uid or URI.
 * @param collection - The URI path collection (`event_types`, `scheduled_events`).
 * @returns The uuid, or `undefined` when the value is neither form.
 */
export const uuidOf = (value: unknown, collection: string): string | undefined => {
  if (typeof value !== 'string') return undefined
  if (isUuid(value)) return value
  if (!/^https?:\/\//i.test(value)) return undefined
  try {
    const segments = new URL(value).pathname.split('/')
    return segments.length === 3 && segments[1] === collection && isUuid(segments[2] ?? '')
      ? segments[2]
      : undefined
  } catch (_error) {
    // Intentional: an unparseable URL is reported by the caller's TypeError.
    return undefined
  }
}

/**
 * Checks an event type id: a uuid from `listEventTypes()` or the event type's URI.
 * @param value - The caller's `eventTypeId`.
 * @param operation - The operation, for the message.
 * @returns The event type uuid.
 * @throws {TypeError} When the value is neither a uuid nor an event type URI.
 */
export const toEventTypeUuid = (value: unknown, operation: string): string => {
  const uuid = uuidOf(value, 'event_types')
  if (uuid === undefined) {
    const slugHint =
      typeof value === 'string' && /[a-z]/.test(value) && !/^https?:/i.test(value)
        ? ' — that looks like a slug: find the event type by slug, then pass its id'
        : ''
    throw new TypeError(
      `${operation} eventTypeId must be a Calendly event type id (the id from listEventTypes(), such ` +
        `as 'AAAAAAAAAAAAAAAA', or its URI 'https://api.calendly.com/event_types/AAAAAAAAAAAAAAAA'), ` +
        `not ${JSON.stringify(value)}${slugHint || ' — never the slug, and never a number'}`,
    )
  }
  return uuid
}

/**
 * Builds the canonical event type URI Calendly takes in request bodies and queries.
 * @param uuid - The event type uuid.
 * @returns `https://api.calendly.com/event_types/<uuid>`.
 */
export const eventTypeUri = (uuid: string): string =>
  `${CALENDLY_DEFAULT_BASE_URL}/event_types/${uuid}`

/**
 * Checks a booking uid: a uid from `createBooking()` / `getBooking()`, or the
 * scheduled event's URI (a webhook's `payload.event`).
 * @param value - The caller's booking uid.
 * @param operation - The operation, for the message.
 * @returns The scheduled event uuid (safe as a URL path segment).
 * @throws {TypeError} When the value is neither a uuid nor a scheduled event URI.
 */
export const toBookingUuid = (value: unknown, operation: string): string => {
  const uuid = uuidOf(value, 'scheduled_events')
  if (uuid === undefined) {
    throw new TypeError(
      `${operation} bookingUid must be the booking's uid (such as 'BBBBBBBBBBBBBBBB' from ` +
        `createBooking().uid) or its scheduled event URI ` +
        `('https://api.calendly.com/scheduled_events/BBBBBBBBBBBBBBBB'), not ${JSON.stringify(value)}`,
    )
  }
  return uuid
}

/**
 * Checks an ISO 8601 date-time that carries an explicit offset and converts
 * it to the UTC form Calendly requires.
 * @param value - The caller's date-time.
 * @param field - The field name, for the message.
 * @returns The same instant as a UTC ISO string (`…Z`).
 * @throws {TypeError} When the value is not a date-time with `Z` or a `±hh:mm` offset.
 */
export const toUtcDateTime = (value: unknown, field: string): string => {
  const ms =
    typeof value === 'string' && DATE_TIME_WITH_OFFSET.test(value) ? Date.parse(value) : Number.NaN
  if (!Number.isFinite(ms)) {
    throw new TypeError(
      `${field} must be an ISO 8601 date-time with an offset or Z (e.g. '2026-12-20T09:00:00Z' ` +
        `or a slot start from getAvailableSlots()), not ${JSON.stringify(value)} — a bare local ` +
        'time is ambiguous',
    )
  }
  return new Date(ms).toISOString()
}

/**
 * Checks one end of a slot range and converts it to an instant: a date
 * (`YYYY-MM-DD`) is read in `timeZone` — the start of that day for `start`,
 * the last millisecond of that day for `end` — and a date-time must carry an offset.
 * @param value - The caller's value.
 * @param field - The field name, for the message.
 * @param edge - Which end of the range this is.
 * @param timeZone - The zone a plain date is read in.
 * @returns The instant, in epoch milliseconds.
 * @throws {TypeError} When the value is neither form, or is not a real calendar date.
 */
export const toRangeBound = (
  value: unknown,
  field: string,
  edge: 'start' | 'end',
  timeZone: string,
): number => {
  if (typeof value === 'string' && DATE_ONLY.test(value)) {
    const [year, month, day] = value.split('-').map(Number) as [number, number, number]
    const utcDay = Date.UTC(year, month - 1, day)
    if (!Number.isFinite(utcDay) || !new Date(utcDay).toISOString().startsWith(value)) {
      throw new TypeError(`${field} ${JSON.stringify(value)} is not a real calendar date`)
    }
    if (edge === 'start') return zonedDayStart(value, timeZone)
    const nextDay = new Date(utcDay + 86_400_000).toISOString().slice(0, 10)
    return zonedDayStart(nextDay, timeZone) - 1
  }
  if (typeof value === 'string' && DATE_TIME_WITH_OFFSET.test(value)) {
    return Date.parse(toUtcDateTime(value, field))
  }
  throw new TypeError(
    `${field} must be a date ('2026-12-20') or an ISO 8601 date-time with an offset or Z ` +
      `('2026-12-20T09:00:00Z'), not ${JSON.stringify(value)}`,
  )
}

/**
 * Checks an IANA time zone name against the runtime's time zone database.
 * @param value - The caller's time zone.
 * @param field - The field name, for the message.
 * @returns The time zone.
 * @throws {TypeError} When the value is not a known IANA time zone.
 */
export const toTimeZone = (value: unknown, field: string): string => {
  if (typeof value === 'string' && value !== '') {
    try {
      Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions()
      return value
    } catch (_error) {
      // Intentional: an unknown zone is reported by the TypeError below.
    }
  }
  throw new TypeError(
    `${field} must be an IANA time zone such as 'Europe/Rome' or 'UTC', not ${JSON.stringify(value)}`,
  )
}

/**
 * Checks an email address (shape only: one `@` with text on both sides).
 * @param value - The caller's email.
 * @param field - The field name, for the message.
 * @returns The trimmed email.
 * @throws {TypeError} When the value is not an email address.
 */
export const toEmail = (value: unknown, field: string): string => {
  const email = typeof value === 'string' ? value.trim() : ''
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new TypeError(`${field} must be an email address, not ${JSON.stringify(value)}`)
  }
  return email
}

/**
 * Checks an optional non-empty string.
 * @param value - The caller's value.
 * @param field - The field name, for the message.
 * @returns The string, or `undefined` when absent.
 * @throws {TypeError} When the value is present but not a non-empty string.
 */
export const toOptionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(
      `${field} must be a non-empty string when present, not ${JSON.stringify(value)}`,
    )
  }
  return value
}

/**
 * Checks an optional phone number in international format: `+`, then 7 to 15
 * digits, which may be separated by spaces, dots, dashes or parentheses.
 * @param value - The caller's phone number.
 * @param field - The field name, for the message.
 * @returns The trimmed number, or `undefined` when absent.
 * @throws {TypeError} When the value is present but not an international phone number.
 */
export const toPhoneNumber = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined
  const phone = typeof value === 'string' ? value.trim() : ''
  const digits = phone.replace(/[\s().-]/g, '')
  if (!/^\+[1-9]\d{6,14}$/.test(digits) || /[^\d\s().+-]/.test(phone)) {
    throw new TypeError(
      `${field} must be a phone number in international format such as '+14155550100', not ` +
        JSON.stringify(value),
    )
  }
  return phone
}

/** Calendly's `invitee` body field of `POST /invitees`. */
export interface CalendlyInviteeInput {
  /** The invitee's full name. */
  name: string
  /** The invitee's email. */
  email: string
  /** The invitee's IANA time zone. */
  timezone: string
  /** The number Calendly sends SMS reminders to. */
  text_reminder_number?: string
}

/**
 * Checks the attendee and converts it to Calendly's invitee object.
 * `language` is not sent: Calendly has no per-invitee language (its emails
 * use the event type's locale).
 * @param attendee - The caller's attendee.
 * @returns Calendly's `invitee` body field.
 * @throws {TypeError} When a field is missing or malformed.
 */
export const toCalendlyInvitee = (attendee: BookingAttendee): CalendlyInviteeInput => {
  const value = attendee as unknown
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('createBooking attendee must be an object with name, email and timeZone')
  }
  const name = typeof attendee.name === 'string' ? attendee.name.trim() : ''
  if (name === '') {
    throw new TypeError(
      'createBooking attendee.name must be a non-empty string (the attendee name)',
    )
  }
  toOptionalString(attendee.language, 'createBooking attendee.language')
  const phoneNumber = toPhoneNumber(attendee.phoneNumber, 'createBooking attendee.phoneNumber')
  return {
    name,
    email: toEmail(attendee.email, 'createBooking attendee.email'),
    timezone: toTimeZone(attendee.timeZone, 'createBooking attendee.timeZone'),
    ...(phoneNumber === undefined ? {} : { text_reminder_number: phoneNumber }),
  }
}

/**
 * Checks the guest list.
 * @param guests - The caller's guest emails.
 * @returns The trimmed emails, or `undefined` when absent or empty.
 * @throws {TypeError} When the list is not an array of email addresses, or has
 *   more than {@link CALENDLY_MAX_GUESTS}.
 */
export const toEventGuests = (guests: unknown): string[] | undefined => {
  if (guests === undefined) return undefined
  if (!Array.isArray(guests)) {
    throw new TypeError('createBooking guests must be an array of email addresses')
  }
  if (guests.length > CALENDLY_MAX_GUESTS) {
    throw new TypeError(
      `createBooking guests has ${guests.length} emails; Calendly takes at most ${CALENDLY_MAX_GUESTS}`,
    )
  }
  const emails = guests.map((guest, index) => toEmail(guest, `createBooking guests[${index}]`))
  return emails.length > 0 ? emails : undefined
}

/**
 * Reads what a caller's `location` asks for. A Calendly kind
 * ({@link CALENDLY_LOCATION_KINDS}) is taken as that kind; any other text is
 * the attendee's own location (`ask_invitee`), which the event type must offer.
 * @param location - The caller's location.
 * @returns The location request, or `undefined` when absent.
 * @throws {TypeError} When the location is present but not a non-empty string.
 */
export const toLocationRequest = (location: unknown): CalendlyLocationRequest | undefined => {
  const value = toOptionalString(location, 'createBooking location')
  if (value === undefined) return undefined
  const kind = CALENDLY_LOCATION_KINDS.find((candidate) => candidate === value)
  if (kind) return { kind }
  if (value === 'ask_invitee') {
    throw new TypeError(
      "createBooking location 'ask_invitee' needs the attendee's own text: pass that text itself " +
        "as location (e.g. 'Our office, 3rd floor')",
    )
  }
  return { kind: 'ask_invitee', location: value.trim() }
}

/**
 * Converts metadata to Calendly's invitee `tracking` object — the only
 * key/value data Calendly stores with a booking. Strings pass through,
 * numbers and booleans become text, `null` / `undefined` are left out. The
 * object always carries all six tracking keys (unset ones `null`), as
 * Calendly's schema requires.
 * @param metadata - The caller's metadata.
 * @returns Calendly's `tracking` body field, or `undefined` when no value is set.
 * @throws {TypeError} When metadata is not an object, a key is not one of
 *   {@link CALENDLY_TRACKING_KEYS}, or a value is not a string, number or boolean.
 */
export const toCalendlyTracking = (
  metadata: unknown,
): Record<CalendlyTrackingKey, string | null> | undefined => {
  if (metadata === undefined) return undefined
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    throw new TypeError('createBooking metadata must be an object of string keys to values')
  }
  const tracking: Record<CalendlyTrackingKey, string | null> = {
    utm_campaign: null,
    utm_source: null,
    utm_medium: null,
    utm_content: null,
    utm_term: null,
    salesforce_uuid: null,
  }
  let set = 0
  for (const [key, value] of Object.entries(metadata)) {
    const trackingKey = CALENDLY_TRACKING_KEYS.find((candidate) => candidate === key)
    if (trackingKey === undefined) {
      throw new TypeError(
        `createBooking metadata.${key} cannot be stored: Calendly keeps only its tracking fields ` +
          `(${CALENDLY_TRACKING_KEYS.join(', ')}). Store your own data (an order id, a user id) in ` +
          'your database keyed by the returned booking.uid instead',
      )
    }
    if (value === null || value === undefined) continue
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new TypeError(
        `createBooking metadata.${key} must be a string, number or boolean — Calendly stores tracking ` +
          'fields as strings',
      )
    }
    tracking[trackingKey] = String(value)
    set += 1
  }
  return set > 0 ? tracking : undefined
}
