/**
 * Cal.com scheduling provider implementation.
 *
 * @module
 */

import type {
  AvailabilitySlot,
  AvailableSlotsParams,
  CreateBookingInput,
  RescheduleBookingParams,
  SchedulingBooking,
  SchedulingEventType,
  SchedulingProvider,
} from '@molecule/api-scheduling'

import {
  CALCOM_API_VERSIONS,
  calcomRequest,
  type CalcomResponse,
  dataOf,
  httpError,
  invalidResponse,
} from './client.js'
import { mapBooking, mapEventTypes, mapSlots } from './mapping.js'
import {
  toCalcomAttendee,
  toCalcomLocation,
  toCalcomMetadata,
  toEventTypeId,
  toGuests,
  toOptionalString,
  toRangeBound,
  toTimeZone,
  toUidSegment,
  toUtcDateTime,
} from './validate.js'

/**
 * Statuses on which a cancel request is checked against the booking's current
 * state before it is reported as a failure: Cal.com refuses to cancel a booking
 * that is already cancelled.
 */
const CANCEL_STATE_CONFLICT_STATUSES = [400, 409, 410] as const

/**
 * Reads the booking out of a booking endpoint's response.
 * @param operation - The provider operation.
 * @param response - The 2xx response.
 * @returns The booking.
 * @throws {CalcomApiError} When the body is not a booking.
 */
const bookingOf = (operation: string, response: CalcomResponse): SchedulingBooking => {
  const booking = mapBooking(dataOf(operation, response))
  if (!booking) throw invalidResponse(operation, response, 'a Cal.com booking')
  return booking
}

/**
 * Lists the authenticated account's event types (`GET /event-types`).
 * @returns Every event type, hidden ones included.
 */
const listEventTypes = async (): Promise<SchedulingEventType[]> => {
  const operation = 'listEventTypes'
  const response = await calcomRequest({
    operation,
    method: 'GET',
    path: '/event-types',
    apiVersion: CALCOM_API_VERSIONS.eventTypes,
  })
  const eventTypes = mapEventTypes(dataOf(operation, response))
  if (!eventTypes) throw invalidResponse(operation, response, 'a list of Cal.com event types')
  return eventTypes
}

/**
 * Lists the free slots of an event type in a range (`GET /slots?format=range`).
 * @param params - The event type id, the range and the time zone.
 * @returns The free slots in ascending start order.
 */
const getAvailableSlots = async (params: AvailableSlotsParams): Promise<AvailabilitySlot[]> => {
  const operation = 'getAvailableSlots'
  const eventTypeId = toEventTypeId(params?.eventTypeId, operation)
  const start = toRangeBound(params.start, `${operation} start`, 'start')
  const end = toRangeBound(params.end, `${operation} end`, 'end')
  if (end.ms < start.ms) {
    throw new TypeError(
      `${operation} end (${params.end}) is before start (${params.start}); pass the earlier time as start`,
    )
  }
  const timeZone =
    params.timeZone === undefined ? undefined : toTimeZone(params.timeZone, `${operation} timeZone`)

  const response = await calcomRequest({
    operation,
    method: 'GET',
    path: '/slots',
    apiVersion: CALCOM_API_VERSIONS.slots,
    query: {
      eventTypeId: String(eventTypeId),
      start: start.query,
      end: end.query,
      timeZone,
      format: 'range',
    },
  })
  const slots = mapSlots(dataOf(operation, response))
  if (!slots) throw invalidResponse(operation, response, 'a date-keyed Cal.com slot map')
  return slots
}

/**
 * Books a meeting (`POST /bookings`).
 * @param input - The event type id, start time, attendee and extras.
 * @returns The created booking (the earliest occurrence for a recurring event type).
 */
const createBooking = async (input: CreateBookingInput): Promise<SchedulingBooking> => {
  const operation = 'createBooking'
  if (typeof input !== 'object' || input === null) {
    throw new TypeError(`${operation} input must be an object with eventTypeId, start and attendee`)
  }
  const guests = toGuests(input.guests)
  const location = toCalcomLocation(input.location)
  const metadata = toCalcomMetadata(input.metadata)
  const body = {
    start: toUtcDateTime(input.start, `${operation} start`),
    eventTypeId: toEventTypeId(input.eventTypeId, operation),
    attendee: toCalcomAttendee(input.attendee),
    ...(guests ? { guests } : {}),
    ...(location ? { location } : {}),
    ...(metadata ? { metadata } : {}),
  }

  const response = await calcomRequest({
    operation,
    method: 'POST',
    path: '/bookings',
    apiVersion: CALCOM_API_VERSIONS.bookings,
    body,
  })
  return bookingOf(operation, response)
}

/**
 * Reads a booking (`GET /bookings/{uid}`).
 * @param bookingUid - The booking's uid.
 * @returns The booking, or `null` on a 404.
 */
const getBooking = async (bookingUid: string): Promise<SchedulingBooking | null> => {
  const operation = 'getBooking'
  const response = await calcomRequest({
    operation,
    method: 'GET',
    path: `/bookings/${toUidSegment(bookingUid, operation)}`,
    apiVersion: CALCOM_API_VERSIONS.bookings,
    accept: [404],
  })
  if (response.status === 404) return null
  return bookingOf(operation, response)
}

/**
 * Moves a booking (`POST /bookings/{uid}/reschedule`).
 * @param bookingUid - The uid of the booking to move.
 * @param params - The new start time and an optional reason.
 * @returns The NEW booking.
 */
const rescheduleBooking = async (
  bookingUid: string,
  params: RescheduleBookingParams,
): Promise<SchedulingBooking> => {
  const operation = 'rescheduleBooking'
  const uid = toUidSegment(bookingUid, operation)
  const start = toUtcDateTime(params?.start, `${operation} start`)
  const reason = toOptionalString(params.reason, `${operation} reason`)

  const response = await calcomRequest({
    operation,
    method: 'POST',
    path: `/bookings/${uid}/reschedule`,
    apiVersion: CALCOM_API_VERSIONS.bookings,
    body: { start, ...(reason === undefined ? {} : { reschedulingReason: reason }) },
  })
  return bookingOf(operation, response)
}

/**
 * Cancels a booking (`POST /bookings/{uid}/cancel`). When Cal.com refuses
 * with a state conflict, the booking is read back: one that is already
 * cancelled counts as done, so a retried cancel resolves.
 * @param bookingUid - The uid of the booking to cancel.
 * @param reason - Why it was cancelled.
 */
const cancelBooking = async (bookingUid: string, reason?: string): Promise<void> => {
  const operation = 'cancelBooking'
  const uid = toUidSegment(bookingUid, operation)
  const cancellationReason = toOptionalString(reason, `${operation} reason`)

  const response = await calcomRequest({
    operation,
    method: 'POST',
    path: `/bookings/${uid}/cancel`,
    apiVersion: CALCOM_API_VERSIONS.bookings,
    body: cancellationReason === undefined ? {} : { cancellationReason },
    accept: CANCEL_STATE_CONFLICT_STATUSES,
  })
  if (response.status >= 200 && response.status < 300) return

  let current: SchedulingBooking | null = null
  try {
    current = await getBooking(bookingUid)
  } catch (_error) {
    // Intentional: the read-back only decides whether the refusal was "already
    // cancelled"; when it fails too, the original refusal below is the error
    // the caller needs (the read-back failure was already reported).
  }
  if (current?.status === 'cancelled') return
  throw httpError(operation, response)
}

/**
 * The Cal.com scheduling provider. Credentials are read from the environment
 * on each call (`CALCOM_API_KEY`, `CALCOM_BASE_URL`), never at import time.
 */
export const provider: SchedulingProvider = {
  name: 'calcom',
  listEventTypes,
  getAvailableSlots,
  createBooking,
  getBooking,
  rescheduleBooking,
  cancelBooking,
}
