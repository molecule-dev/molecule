/**
 * Mapping from Cal.com API v2 response bodies to the `@molecule/api-scheduling`
 * types. Each mapper returns `undefined` for a body that is not what the
 * endpoint documents; the caller turns that into a reported
 * `CalcomApiError`.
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

import { isRecord } from './client.js'

/**
 * Reads a non-empty string field.
 * @param value - The object.
 * @param key - The field.
 * @returns The string, or `undefined`.
 */
const str = (value: Record<string, unknown>, key: string): string | undefined => {
  const field = value[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

/**
 * Reads an id field that Cal.com reports as a number (or a string).
 * @param value - The object.
 * @param key - The field.
 * @returns The id as a string, or `undefined`.
 */
const idOf = (value: Record<string, unknown>, key: string): string | undefined => {
  const field = value[key]
  if (typeof field === 'number' && Number.isFinite(field)) return String(field)
  return typeof field === 'string' && field !== '' ? field : undefined
}

/**
 * Whether a string is an absolute http(s) URL.
 * @param value - The string.
 * @returns `true` for an http(s) URL.
 */
const isHttpUrl = (value: string | undefined): value is string =>
  value !== undefined && /^https?:\/\/\S+$/i.test(value)

/**
 * Maps Cal.com's booking status to the core status.
 *
 * - A booking that was moved carries `rescheduledToUid` → `'rescheduled'`.
 * - `awaiting_host` (a live instant meeting waiting for its host) → `'accepted'`.
 * - Any status Cal.com adds later → `'pending'`, never `'accepted'`, so an
 *   unknown state is never mistaken for a confirmed meeting.
 * @param booking - The Cal.com booking.
 * @returns The core status.
 */
export const mapStatus = (booking: Record<string, unknown>): SchedulingBookingStatus => {
  if (str(booking, 'rescheduledToUid')) return 'rescheduled'
  switch (booking.status) {
    case 'accepted':
    case 'awaiting_host':
      return 'accepted'
    case 'cancelled':
      return 'cancelled'
    case 'rejected':
      return 'rejected'
    default:
      return 'pending'
  }
}

/**
 * Maps one Cal.com attendee.
 * @param attendee - The Cal.com attendee.
 * @returns The core attendee, or `undefined` when it has no name or email.
 */
const mapAttendee = (attendee: unknown): BookingAttendee | undefined => {
  if (!isRecord(attendee)) return undefined
  const name = str(attendee, 'name')
  const email = str(attendee, 'email')
  if (!name || !email) return undefined
  const language = str(attendee, 'language')
  const phoneNumber = str(attendee, 'phoneNumber')
  return {
    name,
    email,
    timeZone: str(attendee, 'timeZone') ?? 'UTC',
    ...(language ? { language } : {}),
    ...(phoneNumber ? { phoneNumber } : {}),
  }
}

/**
 * Maps one Cal.com booking (`BookingOutput_2024_08_13` and its seated,
 * recurring and instant variants).
 * @param value - The booking object.
 * @returns The core booking, or `undefined` when a required field is missing.
 */
const mapOneBooking = (value: unknown): SchedulingBooking | undefined => {
  if (!isRecord(value)) return undefined
  const id = idOf(value, 'id')
  const uid = str(value, 'uid')
  const start = str(value, 'start')
  const end = str(value, 'end')
  if (!id || !uid || !start || !end) return undefined

  const eventType = isRecord(value.eventType) ? value.eventType : undefined
  const eventTypeId = (eventType ? idOf(eventType, 'id') : undefined) ?? idOf(value, 'eventTypeId')
  const meetingUrl = [str(value, 'meetingUrl'), str(value, 'location')].find(isHttpUrl)
  const attendees = Array.isArray(value.attendees)
    ? value.attendees.map(mapAttendee).filter((attendee) => attendee !== undefined)
    : []
  const metadata =
    isRecord(value.metadata) && Object.keys(value.metadata).length > 0
      ? { ...value.metadata }
      : undefined

  return {
    id,
    uid,
    title: str(value, 'title') ?? '',
    status: mapStatus(value),
    start,
    end,
    ...(eventTypeId ? { eventTypeId } : {}),
    ...(meetingUrl ? { meetingUrl } : {}),
    attendees,
    ...(metadata ? { metadata } : {}),
  }
}

/**
 * Maps a Cal.com booking response `data`. A recurring booking comes back as
 * an array of occurrences; the earliest occurrence is returned.
 * @param data - The response `data`.
 * @returns The core booking, or `undefined` when the body is not a booking.
 */
export const mapBooking = (data: unknown): SchedulingBooking | undefined => {
  if (!Array.isArray(data)) return mapOneBooking(data)
  const occurrences = data.map(mapOneBooking)
  if (occurrences.length === 0 || occurrences.some((occurrence) => occurrence === undefined)) {
    return undefined
  }
  return (occurrences as SchedulingBooking[]).reduce((earliest, occurrence) =>
    Date.parse(occurrence.start) < Date.parse(earliest.start) ? occurrence : earliest,
  )
}

/**
 * Maps one Cal.com event type (`EventTypeOutput`).
 * @param value - The event type object.
 * @returns The core event type, or `undefined` when a required field is missing.
 */
const mapOneEventType = (value: unknown): SchedulingEventType | undefined => {
  if (!isRecord(value)) return undefined
  const id = idOf(value, 'id')
  const slug = str(value, 'slug')
  const title = str(value, 'title')
  const lengthMinutes = value.lengthInMinutes
  if (!id || !slug || !title || typeof lengthMinutes !== 'number' || !(lengthMinutes > 0)) {
    return undefined
  }
  const description = str(value, 'description')
  const bookingUrl = str(value, 'bookingUrl')
  return {
    id,
    slug,
    title,
    ...(description ? { description } : {}),
    lengthMinutes,
    hidden: value.hidden === true,
    ...(isHttpUrl(bookingUrl) ? { bookingUrl } : {}),
  }
}

/**
 * Maps Cal.com's event type list `data`.
 * @param data - The response `data` (an array of event types).
 * @returns The core event types, or `undefined` when the body is not a list of event types.
 */
export const mapEventTypes = (data: unknown): SchedulingEventType[] | undefined => {
  if (!Array.isArray(data)) return undefined
  const eventTypes = data.map(mapOneEventType)
  return eventTypes.some((eventType) => eventType === undefined)
    ? undefined
    : (eventTypes as SchedulingEventType[])
}

/**
 * Maps Cal.com's date-keyed slots `data` (`{ '2026-12-20': [{ start, end }] }`;
 * items may also be bare start strings) to one list in ascending start order.
 * @param data - The response `data`.
 * @returns The slots, or `undefined` when the body is not a date-keyed slot map.
 */
export const mapSlots = (data: unknown): AvailabilitySlot[] | undefined => {
  if (!isRecord(data)) return undefined
  const slots: AvailabilitySlot[] = []
  for (const daySlots of Object.values(data)) {
    if (!Array.isArray(daySlots)) return undefined
    for (const item of daySlots) {
      const start =
        typeof item === 'string' ? item : isRecord(item) ? str(item, 'start') : undefined
      if (!start || !Number.isFinite(Date.parse(start))) return undefined
      const end = isRecord(item) ? str(item, 'end') : undefined
      slots.push(end ? { start, end } : { start })
    }
  }
  return slots.sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
}
