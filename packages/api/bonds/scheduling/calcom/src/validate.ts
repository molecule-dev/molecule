/**
 * Input validation and conversion for Cal.com requests. Every check runs
 * BEFORE a request is sent and throws a `TypeError` that names the field and
 * the fix, so a bad call never reaches Cal.com as a vague 400.
 *
 * @module
 */

import type { BookingAttendee } from '@molecule/api-scheduling'

/** An ISO 8601 date-time with an explicit `Z` or `±hh:mm` offset. */
const DATE_TIME_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i

/** A calendar date (`YYYY-MM-DD`). */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/** Cal.com's metadata limits: at most 50 keys, keys up to 40 characters, values up to 500. */
export const CALCOM_METADATA_LIMITS = {
  maxKeys: 50,
  maxKeyLength: 40,
  maxValueLength: 500,
} as const

/**
 * Cal.com's location kinds that refer to a location the ORGANIZER configured
 * on the event type; sent as `{ type }`.
 */
export const CALCOM_ORGANIZER_LOCATION_TYPES = [
  'address',
  'link',
  'phone',
  'organizersDefaultApp',
] as const

/** Cal.com's conferencing integrations accepted as a booking location (`{ type: 'integration' }`). */
export const CALCOM_LOCATION_INTEGRATIONS = [
  'cal-video',
  'google-meet',
  'zoom',
  'whereby-video',
  'whatsapp-video',
  'webex-video',
  'telegram-video',
  'tandem',
  'sylaps-video',
  'skype-video',
  'sirius-video',
  'signal-video',
  'shimmer-video',
  'salesroom-video',
  'roam-video',
  'riverside-video',
  'ping-video',
  'office365-video',
  'mirotalk-video',
  'jitsi',
  'jelly-video',
  'jelly-conferencing',
  'huddle',
  'facetime-video',
  'element-call-video',
  'eightxeight-video',
  'discord-video',
  'demodesk-video',
  'campfire-video',
] as const

/** The location object Cal.com's booking endpoint takes. */
export type CalcomBookingLocation =
  | { type: (typeof CALCOM_ORGANIZER_LOCATION_TYPES)[number] }
  | { type: 'integration'; integration: string }
  | { type: 'attendeeDefined'; location: string }

/**
 * Checks a Cal.com event type id and converts it to the number Cal.com takes.
 * @param value - The caller's `eventTypeId`.
 * @param operation - The operation, for the message.
 * @returns The id as a number.
 * @throws {TypeError} When the value is not a positive integer or a string of digits.
 */
export const toEventTypeId = (value: unknown, operation: string): number => {
  const id =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d{1,15}$/.test(value)
        ? Number(value)
        : Number.NaN
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new TypeError(
      `${operation} eventTypeId must be a Cal.com event type id (a positive integer such as 42 ` +
        `or '42'), not ${JSON.stringify(value)} — use an id from listEventTypes(), never the slug`,
    )
  }
  return id
}

/**
 * Checks a booking uid and encodes it as one URL path segment.
 * @param value - The caller's booking uid.
 * @param operation - The operation, for the message.
 * @returns The percent-encoded uid.
 * @throws {TypeError} When the uid is not a non-empty string without whitespace.
 */
export const toUidSegment = (value: unknown, operation: string): string => {
  if (typeof value !== 'string' || value === '' || /\s/.test(value)) {
    throw new TypeError(
      `${operation} bookingUid must be the booking's uid (a non-empty string such as ` +
        `'bk_7Yt2s9QfZx' from createBooking().uid), not ${JSON.stringify(value)}`,
    )
  }
  return encodeURIComponent(value)
}

/**
 * Checks an ISO 8601 date-time that carries an explicit offset and converts
 * it to the UTC form Cal.com requires.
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
 * Checks one end of a slot range: a date (`YYYY-MM-DD`), passed through for
 * Cal.com's whole-day semantics, or a date-time with an offset, converted to UTC.
 * @param value - The caller's value.
 * @param field - The field name, for the message.
 * @param edge - Which end of the range this is: Cal.com reads a date as the
 *   start of that day for `start` and the end of that day for `end`.
 * @returns The value to send and the instant it denotes (for ordering checks).
 * @throws {TypeError} When the value is neither form.
 */
export const toRangeBound = (
  value: unknown,
  field: string,
  edge: 'start' | 'end',
): { query: string; ms: number } => {
  if (typeof value === 'string' && DATE_ONLY.test(value)) {
    const ms = Date.parse(`${value}T${edge === 'start' ? '00:00:00.000' : '23:59:59.999'}Z`)
    if (Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value))
      return { query: value, ms }
    throw new TypeError(`${field} ${JSON.stringify(value)} is not a real calendar date`)
  }
  if (typeof value === 'string' && DATE_TIME_WITH_OFFSET.test(value)) {
    const query = toUtcDateTime(value, field)
    return { query, ms: Date.parse(query) }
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
 * Checks the attendee and converts it to Cal.com's attendee object.
 * @param attendee - The caller's attendee.
 * @returns Cal.com's `attendee` body field.
 * @throws {TypeError} When a field is missing or malformed.
 */
export const toCalcomAttendee = (attendee: BookingAttendee): Record<string, string> => {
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
  const language = toOptionalString(attendee.language, 'createBooking attendee.language')
  const phoneNumber = toOptionalString(attendee.phoneNumber, 'createBooking attendee.phoneNumber')
  return {
    name,
    email: toEmail(attendee.email, 'createBooking attendee.email'),
    timeZone: toTimeZone(attendee.timeZone, 'createBooking attendee.timeZone'),
    ...(language === undefined ? {} : { language }),
    ...(phoneNumber === undefined ? {} : { phoneNumber }),
  }
}

/**
 * Checks the guest list.
 * @param guests - The caller's guest emails.
 * @returns The trimmed emails, or `undefined` when absent or empty.
 * @throws {TypeError} When the list is not an array of email addresses.
 */
export const toGuests = (guests: unknown): string[] | undefined => {
  if (guests === undefined) return undefined
  if (!Array.isArray(guests)) {
    throw new TypeError('createBooking guests must be an array of email addresses')
  }
  const emails = guests.map((guest, index) => toEmail(guest, `createBooking guests[${index}]`))
  return emails.length > 0 ? emails : undefined
}

/**
 * Converts a location string to Cal.com's location object. An organizer
 * location kind (`'address'`, `'link'`, `'phone'`, `'organizersDefaultApp'`)
 * refers to what the organizer set on the event type; an integration slug
 * (`'cal-video'`, `'zoom'`, …) books that conferencing app; any other text
 * is the attendee's own location (`attendeeDefined`).
 * @param location - The caller's location.
 * @returns Cal.com's `location` body field, or `undefined` when absent.
 * @throws {TypeError} When the location is present but not a non-empty string.
 */
export const toCalcomLocation = (location: unknown): CalcomBookingLocation | undefined => {
  const value = toOptionalString(location, 'createBooking location')
  if (value === undefined) return undefined
  const organizerType = CALCOM_ORGANIZER_LOCATION_TYPES.find((type) => type === value)
  if (organizerType) return { type: organizerType }
  const integration = CALCOM_LOCATION_INTEGRATIONS.find((slug) => slug === value)
  if (integration) return { type: 'integration', integration }
  return { type: 'attendeeDefined', location: value }
}

/**
 * Converts metadata to the string map Cal.com stores, enforcing its limits.
 * Strings pass through, numbers and booleans become their text, and
 * `null` / `undefined` values are left out.
 * @param metadata - The caller's metadata.
 * @returns Cal.com's `metadata` body field, or `undefined` when empty.
 * @throws {TypeError} When metadata is not an object, a value is not a
 *   string, number or boolean, or a Cal.com limit is exceeded.
 */
export const toCalcomMetadata = (metadata: unknown): Record<string, string> | undefined => {
  if (metadata === undefined) return undefined
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    throw new TypeError('createBooking metadata must be an object of string keys to values')
  }
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(metadata)) {
    if (value === null || value === undefined) continue
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new TypeError(
        `createBooking metadata.${key} must be a string, number or boolean — Cal.com stores ` +
          'metadata as strings; JSON.stringify nested data yourself',
      )
    }
    const text = String(value)
    if (key.length > CALCOM_METADATA_LIMITS.maxKeyLength) {
      throw new TypeError(
        `createBooking metadata key '${key.slice(0, 50)}…' is longer than Cal.com's ` +
          `${CALCOM_METADATA_LIMITS.maxKeyLength}-character limit`,
      )
    }
    if (text.length > CALCOM_METADATA_LIMITS.maxValueLength) {
      throw new TypeError(
        `createBooking metadata.${key} is longer than Cal.com's ` +
          `${CALCOM_METADATA_LIMITS.maxValueLength}-character limit`,
      )
    }
    result[key] = text
  }
  const count = Object.keys(result).length
  if (count > CALCOM_METADATA_LIMITS.maxKeys) {
    throw new TypeError(
      `createBooking metadata has ${count} keys; Cal.com stores at most ${CALCOM_METADATA_LIMITS.maxKeys}`,
    )
  }
  return count > 0 ? result : undefined
}
