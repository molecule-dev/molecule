/**
 * Calendly scheduling provider implementation.
 *
 * @module
 */

import type {
  AvailabilitySlot,
  AvailableSlotsParams,
  CreateBookingInput,
  SchedulingBooking,
  SchedulingEventType,
  SchedulingProvider,
} from '@molecule/api-scheduling'

import {
  CalendlyApiError,
  calendlyCollection,
  calendlyRequest,
  failure,
  httpError,
  invalidResponse,
  isRecord,
  resolveUserUri,
  resourceOf,
  stringOf,
} from './client.js'
import { getScheduledEvent, readBooking } from './events.js'
import { mapAvailableTimes, mapEventTypes } from './mapping.js'
import {
  type CalendlyInviteeInput,
  type CalendlyLocationRequest,
  eventTypeUri,
  toBookingUuid,
  toCalendlyInvitee,
  toCalendlyTracking,
  toEventGuests,
  toEventTypeUuid,
  toLocationRequest,
  toOptionalString,
  toRangeBound,
  toTimeZone,
  toUtcDateTime,
  uuidOf,
} from './validate.js'

/** The longest range one `GET /event_type_available_times` call may cover (Calendly's limit), in days. */
export const CALENDLY_AVAILABILITY_WINDOW_DAYS = 31

/** The longest range `getAvailableSlots()` takes (three Calendly windows), in days. */
export const CALENDLY_MAX_SLOT_RANGE_DAYS = 93

/**
 * How far past "now" a range is moved forward when it starts earlier, in
 * milliseconds: Calendly refuses a `start_time` in the past, and the margin
 * absorbs clock skew.
 */
export const CALENDLY_START_LEAD_MS = 60_000

/** One day, in milliseconds. */
const DAY_MS = 86_400_000

/**
 * Lists the event types of the user (`CALENDLY_USER_URI`, else the token
 * owner) that can be booked (`GET /event_types?user=…&active=true`, every page).
 * @returns Every active event type, hidden (secret) ones included.
 */
const listEventTypes = async (): Promise<SchedulingEventType[]> => {
  const operation = 'listEventTypes'
  const user = await resolveUserUri(operation)
  const items = await calendlyCollection({
    operation,
    method: 'GET',
    path: '/event_types',
    query: { user, active: 'true', sort: 'position:asc' },
  })
  const eventTypes = mapEventTypes(items)
  if (!eventTypes) {
    throw invalidResponse(operation, { status: 200, body: items }, 'a list of Calendly event types')
  }
  return eventTypes
}

/**
 * Lists the free start times of an event type in a range
 * (`GET /event_type_available_times`, one call per 31-day window).
 * @param params - The event type id, the range and the time zone.
 * @returns The free slots in ascending start order.
 */
const getAvailableSlots = async (params: AvailableSlotsParams): Promise<AvailabilitySlot[]> => {
  const operation = 'getAvailableSlots'
  if (typeof params !== 'object' || params === null) {
    throw new TypeError(`${operation} params must be an object with eventTypeId, start and end`)
  }
  const uuid = toEventTypeUuid(params.eventTypeId, operation)
  const timeZone =
    params.timeZone === undefined ? 'UTC' : toTimeZone(params.timeZone, `${operation} timeZone`)
  const startMs = toRangeBound(params.start, `${operation} start`, 'start', timeZone)
  const endMs = toRangeBound(params.end, `${operation} end`, 'end', timeZone)
  if (endMs < startMs) {
    throw new TypeError(
      `${operation} end (${params.end}) is before start (${params.start}); pass the earlier time as start`,
    )
  }
  if (endMs - startMs > CALENDLY_MAX_SLOT_RANGE_DAYS * DAY_MS) {
    throw new TypeError(
      `${operation} covers more than ${CALENDLY_MAX_SLOT_RANGE_DAYS} days; ask for a shorter range ` +
        '(e.g. the week or month the visitor is looking at)',
    )
  }

  const from = Math.max(startMs, Date.now() + CALENDLY_START_LEAD_MS)
  const slots = new Map<number, AvailabilitySlot>()
  const windowMs = CALENDLY_AVAILABILITY_WINDOW_DAYS * DAY_MS
  for (let windowStart = from; windowStart < endMs; windowStart += windowMs) {
    const response = await calendlyRequest({
      operation,
      method: 'GET',
      path: '/event_type_available_times',
      query: {
        event_type: eventTypeUri(uuid),
        start_time: new Date(windowStart).toISOString(),
        end_time: new Date(Math.min(windowStart + windowMs, endMs)).toISOString(),
      },
    })
    const times = mapAvailableTimes(response.body, timeZone)
    if (!times) throw invalidResponse(operation, response, 'a list of Calendly available times')
    for (const { ms, slot } of times) {
      if (ms >= from && ms <= endMs) slots.set(ms, slot)
    }
  }
  return [...slots.entries()].sort(([a], [b]) => a - b).map(([, slot]) => slot)
}

/**
 * Builds Calendly's `location` body field for a booking. `physical` and
 * `custom` copy the text the organizer set on the event type (read with
 * `GET /event_types/{uuid}`); `outbound_call` sends the attendee's phone.
 * @param operation - The provider operation.
 * @param uuid - The event type uuid.
 * @param request - What the caller's `location` asks for.
 * @param invitee - The checked invitee (for its phone number).
 * @returns The `location` body field.
 * @throws {TypeError} When the event type does not offer the kind, or `outbound_call` has no phone.
 */
const toCalendlyLocation = async (
  operation: string,
  uuid: string,
  request: CalendlyLocationRequest,
  invitee: CalendlyInviteeInput,
): Promise<Record<string, string>> => {
  if (request.kind === 'ask_invitee') return { kind: request.kind, location: request.location }
  if (request.kind === 'outbound_call') {
    if (!invitee.text_reminder_number) {
      throw new TypeError(
        `${operation} location 'outbound_call' needs attendee.phoneNumber — the number the host calls`,
      )
    }
    return { kind: request.kind, location: invitee.text_reminder_number }
  }
  if (request.kind !== 'physical' && request.kind !== 'custom') return { kind: request.kind }

  const response = await calendlyRequest({ operation, method: 'GET', path: `/event_types/${uuid}` })
  const locations = resourceOf(operation, response, 'event type').locations
  const configured = (Array.isArray(locations) ? locations : []).filter(isRecord)
  const match = configured.find((location) => location.kind === request.kind)
  if (!match) {
    const offered = configured.map((location) => stringOf(location, 'kind')).filter(Boolean)
    throw new TypeError(
      `${operation} location '${request.kind}' is not offered by this event type; it offers ` +
        `${offered.length > 0 ? offered.map((kind) => `'${kind}'`).join(', ') : 'no configurable location'}`,
    )
  }
  const text = stringOf(match, 'location')
  return text ? { kind: request.kind, location: text } : { kind: request.kind }
}

/**
 * Books a meeting (`POST /invitees`, Calendly's Scheduling API), then reads
 * the new scheduled event back.
 * @param input - The event type id, start time, attendee and extras.
 * @returns The created booking.
 */
const createBooking = async (input: CreateBookingInput): Promise<SchedulingBooking> => {
  const operation = 'createBooking'
  if (typeof input !== 'object' || input === null) {
    throw new TypeError(`${operation} input must be an object with eventTypeId, start and attendee`)
  }
  const uuid = toEventTypeUuid(input.eventTypeId, operation)
  const startTime = toUtcDateTime(input.start, `${operation} start`)
  const invitee = toCalendlyInvitee(input.attendee)
  const guests = toEventGuests(input.guests)
  const locationRequest = toLocationRequest(input.location)
  const tracking = toCalendlyTracking(input.metadata)
  const location = locationRequest
    ? await toCalendlyLocation(operation, uuid, locationRequest, invitee)
    : undefined

  const response = await calendlyRequest({
    operation,
    method: 'POST',
    path: '/invitees',
    body: {
      event_type: eventTypeUri(uuid),
      start_time: startTime,
      invitee,
      ...(location ? { location } : {}),
      ...(guests ? { event_guests: guests } : {}),
      ...(tracking ? { tracking } : {}),
    },
  })
  const bookingUid = uuidOf(
    stringOf(resourceOf(operation, response, 'invitee'), 'event'),
    'scheduled_events',
  )
  if (!bookingUid) {
    throw invalidResponse(operation, response, 'a Calendly invitee with its scheduled event URI')
  }

  let booking: SchedulingBooking | null
  try {
    booking = await readBooking(operation, bookingUid)
  } catch (error) {
    throw readBackFailure(bookingUid, error)
  }
  if (!booking) throw readBackFailure(bookingUid, undefined)
  return booking
}

/**
 * Builds (and reports) the error for a booking that Calendly created but
 * that could not be read back — it carries the uid so the caller never books twice.
 * @param bookingUid - The created booking's uid.
 * @param cause - The read-back failure, if one was thrown.
 * @returns The error to throw.
 */
const readBackFailure = (bookingUid: string, cause: unknown): CalendlyApiError =>
  failure(
    'CalendlyReadBackFailed',
    new CalendlyApiError(
      `Calendly created booking ${bookingUid} but reading it back failed — do not book again; ` +
        `read it later with getBooking('${bookingUid}')`,
      { operation: 'createBooking', bookingUid, ...(cause === undefined ? {} : { cause }) },
    ),
  )

/**
 * Reads a booking (`GET /scheduled_events/{uuid}` and its invitees).
 * @param bookingUid - The booking's uid (or its scheduled event URI).
 * @returns The booking, or `null` on a 404.
 */
const getBooking = async (bookingUid: string): Promise<SchedulingBooking | null> => {
  const operation = 'getBooking'
  return readBooking(operation, toBookingUuid(bookingUid, operation))
}

/**
 * Calendly's API cannot move a booking: it has no reschedule endpoint.
 * @returns Never — it always rejects.
 * @throws {Error} Always, naming the two ways to move a Calendly booking.
 */
const rescheduleBooking = async (): Promise<SchedulingBooking> => {
  throw new Error(
    "rescheduleBooking is not available for Calendly: Calendly's API has no way to move a booking. " +
      'Send the invitee their own reschedule link (getInviteeLinks(uid) from ' +
      "'@molecule/api-scheduling-calendly' — Calendly also emails it to them), or cancelBooking(uid) " +
      "and createBooking() at the new time (the old booking then reads 'cancelled', not 'rescheduled').",
  )
}

/**
 * Cancels a booking (`POST /scheduled_events/{uuid}/cancellation`). An
 * already-cancelled booking resolves without a second cancellation; a group
 * event with more than one active invitee is refused, because Calendly would
 * cancel it for all of them.
 * @param bookingUid - The uid of the booking to cancel (or its scheduled event URI).
 * @param reason - Why it was cancelled.
 */
const cancelBooking = async (bookingUid: string, reason?: string): Promise<void> => {
  const operation = 'cancelBooking'
  const uuid = toBookingUuid(bookingUid, operation)
  const cancellationReason = toOptionalString(reason, `${operation} reason`)

  const lookup = await getScheduledEvent(operation, uuid)
  if (!lookup.event) throw httpError(operation, lookup.response)
  if (lookup.event.status === 'canceled') return
  const counter = lookup.event.invitees_counter
  const activeInvitees =
    isRecord(counter) && typeof counter.active === 'number' ? counter.active : 0
  if (activeInvitees > 1) {
    throw new Error(
      `cancelBooking refused: booking ${uuid} is a group event with ${activeInvitees} active ` +
        "invitees, and Calendly's API can only cancel the whole event — for all of them. To cancel " +
        "one invitee's place, send them their own cancel link (getInviteeLinks(uid)); to cancel " +
        'the whole event, cancel it in Calendly.',
    )
  }

  const response = await calendlyRequest({
    operation,
    method: 'POST',
    path: `/scheduled_events/${uuid}/cancellation`,
    body: cancellationReason === undefined ? {} : { reason: cancellationReason },
    accept: [403],
  })
  if (response.status >= 200 && response.status < 300) return

  // Calendly answers 403 for "Event is already canceled" (as well as for an
  // event in the past or a missing permission): a booking that is cancelled
  // by now — e.g. by a concurrent request — counts as done.
  let current: Record<string, unknown> | undefined
  try {
    current = (await getScheduledEvent(operation, uuid)).event
  } catch (_error) {
    // Intentional: the read-back only decides whether the refusal was "already
    // cancelled"; when it fails too, the original refusal below is the error
    // the caller needs (the read-back failure was already reported).
  }
  if (current?.status === 'canceled') return
  throw httpError(operation, response)
}

/**
 * The Calendly scheduling provider. Credentials are read from the environment
 * on each call (`CALENDLY_ACCESS_TOKEN`, `CALENDLY_USER_URI`,
 * `CALENDLY_BASE_URL`), never at import time.
 */
export const provider: SchedulingProvider = {
  name: 'calendly',
  listEventTypes,
  getAvailableSlots,
  createBooking,
  getBooking,
  rescheduleBooking,
  cancelBooking,
}
