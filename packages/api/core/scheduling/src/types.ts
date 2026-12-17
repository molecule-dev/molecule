/**
 * Type definitions for the scheduling core interface.
 *
 * @module
 */

/**
 * A kind of meeting people can book (e.g. "30 min intro call"), as configured
 * in the scheduling service.
 */
export interface SchedulingEventType {
  /** The event type's id in the scheduling service, as a string. Pass it as `eventTypeId`. */
  id: string
  /** The URL slug of the event type (e.g. `'intro-call'`). */
  slug: string
  /** The event type's title shown to bookers. */
  title: string
  /** The event type's description, when it has one. */
  description?: string
  /** The default meeting length, in minutes. */
  lengthMinutes: number
  /** `true` when the event type is hidden from the public booking page. */
  hidden?: boolean
  /** The public booking page URL for the event type, when the service reports one. */
  bookingUrl?: string
}

/** One bookable start time. */
export interface AvailabilitySlot {
  /**
   * The slot's start as an ISO 8601 date-time with an offset (in the requested
   * time zone, or UTC). Pass it unchanged as `start` to `createBooking()`.
   */
  start: string
  /** The slot's end as an ISO 8601 date-time, when the service reports it. */
  end?: string
}

/** The person a booking is for. */
export interface BookingAttendee {
  /** The attendee's full name. */
  name: string
  /** The attendee's email address; confirmations and reminders go here. */
  email: string
  /** The attendee's IANA time zone (e.g. `'Europe/Rome'`), used in their emails. */
  timeZone: string
  /** The attendee's preferred language code (e.g. `'en'`, `'pt-BR'`). */
  language?: string
  /** The attendee's phone number in international format (e.g. `'+14155550100'`). */
  phoneNumber?: string
}

/**
 * A booking's state.
 *
 * - `accepted` — confirmed; the meeting will happen.
 * - `pending` — waiting for the host to confirm (event types that require confirmation).
 * - `cancelled` — cancelled by the host or the attendee.
 * - `rejected` — the host declined a booking that needed confirmation.
 * - `rescheduled` — moved to a new time; the move created a NEW booking with its own uid.
 */
export type SchedulingBookingStatus =
  'accepted' | 'pending' | 'cancelled' | 'rejected' | 'rescheduled'

/** A booked meeting. */
export interface SchedulingBooking {
  /** The booking's id in the scheduling service, as a string. */
  id: string
  /** The booking's uid — the handle every booking operation takes. Store it. */
  uid: string
  /** The booking's title. */
  title: string
  /** The booking's state. */
  status: SchedulingBookingStatus
  /** The meeting start as an ISO 8601 date-time. */
  start: string
  /** The meeting end as an ISO 8601 date-time. */
  end: string
  /** The id of the event type that was booked, when known. */
  eventTypeId?: string
  /** The video meeting URL, when the meeting has one. */
  meetingUrl?: string
  /** The people the booking is for (not the hosts). */
  attendees: BookingAttendee[]
  /** Your own key/value data stored with the booking. */
  metadata?: Record<string, unknown>
}

/** What `createBooking()` books. */
export interface CreateBookingInput {
  /** The event type to book — an `id` from `listEventTypes()`, never its slug. */
  eventTypeId: string | number
  /**
   * The start time: a slot `start` from `getAvailableSlots()`, or any ISO 8601
   * date-time WITH an offset or `Z` (a bare local time is ambiguous and rejected).
   */
  start: string
  /** The person the booking is for. */
  attendee: BookingAttendee
  /** Extra guest email addresses invited to the meeting. */
  guests?: string[]
  /** Where the meeting happens — one of the locations the event type offers (provider-specific). */
  location?: string
  /** Your own key/value data to store with the booking (e.g. your order id). */
  metadata?: Record<string, unknown>
}

/** Parameters for `getAvailableSlots()`. */
export interface AvailableSlotsParams {
  /** The event type to check — an `id` from `listEventTypes()`. */
  eventTypeId: string | number
  /**
   * Start of the range: a date (`'2026-12-20'`, from the start of that day) or
   * an ISO 8601 date-time with an offset or `Z`.
   */
  start: string
  /**
   * End of the range: a date (`'2026-12-21'`, to the end of that day) or an
   * ISO 8601 date-time with an offset or `Z`.
   */
  end: string
  /** The IANA time zone the returned slot times are expressed in (default UTC). */
  timeZone?: string
}

/** Parameters for `rescheduleBooking()`. */
export interface RescheduleBookingParams {
  /** The new start time — a slot `start`, or an ISO 8601 date-time with an offset or `Z`. */
  start: string
  /** Why the booking moved; shown to the other party. */
  reason?: string
}

/**
 * A scheduling provider: the interface every scheduling bond (Cal.com, …)
 * implements.
 */
export interface SchedulingProvider {
  /** The provider's name (e.g. `'calcom'`). */
  readonly name: string

  /**
   * Lists the event types (bookable meeting kinds) of the authenticated account.
   *
   * @returns Every event type, hidden ones included.
   */
  listEventTypes(): Promise<SchedulingEventType[]>

  /**
   * Lists the start times that can still be booked for an event type in a range.
   *
   * @param params - The event type, the range and the time zone to express slots in.
   * @returns The free slots in ascending start order; empty when none are free.
   */
  getAvailableSlots(params: AvailableSlotsParams): Promise<AvailabilitySlot[]>

  /**
   * Books a meeting.
   *
   * @param input - The event type, start time, attendee and optional extras.
   * @returns The created booking — store its `uid`.
   */
  createBooking(input: CreateBookingInput): Promise<SchedulingBooking>

  /**
   * Reads a booking.
   *
   * @param bookingUid - The booking's uid.
   * @returns The booking, or `null` when no booking has that uid.
   */
  getBooking(bookingUid: string): Promise<SchedulingBooking | null>

  /**
   * Moves a booking to a new start time.
   *
   * @param bookingUid - The uid of the booking to move.
   * @param params - The new start time and an optional reason.
   * @returns The NEW booking, which has its own uid; the old uid then reads as `rescheduled`.
   */
  rescheduleBooking(bookingUid: string, params: RescheduleBookingParams): Promise<SchedulingBooking>

  /**
   * Cancels a booking.
   *
   * @param bookingUid - The uid of the booking to cancel.
   * @param reason - Why it was cancelled; shown to the other party.
   */
  cancelBooking(bookingUid: string, reason?: string): Promise<void>
}
