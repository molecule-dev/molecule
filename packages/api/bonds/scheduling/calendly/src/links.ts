/**
 * Calendly-only helpers beyond the scheduling interface: single-use
 * scheduling links, and each invitee's own cancel / reschedule links.
 *
 * @module
 */

import { calendlyRequest, invalidResponse, isRecord, resourceOf, stringOf } from './client.js'
import { getScheduledEvent, listInvitees } from './events.js'
import { eventTypeUri, toBookingUuid, toEventTypeUuid } from './validate.js'

/** A single-use Calendly scheduling link. */
export interface CalendlySchedulingLink {
  /** The booking page URL; it books ONE meeting, then stops working. */
  bookingUrl: string
  /** The event type the link books (its uuid). */
  eventTypeId: string
}

/** One invitee's own Calendly links. */
export interface CalendlyInviteeLinks {
  /** The invitee's name. */
  name: string
  /** The invitee's email. */
  email: string
  /** Calendly's page where this invitee cancels their own place. */
  cancelUrl: string
  /** Calendly's page where this invitee moves their booking to another time. */
  rescheduleUrl: string
}

/**
 * Creates a single-use scheduling link for an event type
 * (`POST /scheduling_links`, `max_event_count: 1`): send it to one person,
 * who books one meeting on Calendly's own page. Works on every Calendly plan,
 * unlike `createBooking()`.
 *
 * @param eventTypeId - The event type — an `id` from `listEventTypes()` (or its URI).
 * @returns The booking URL and the event type id.
 * @throws {TypeError} When `eventTypeId` is not a Calendly event type id or URI.
 * @throws {CalendlyApiError} When Calendly refuses or returns no http(s) booking URL.
 */
export const createSchedulingLink = async (
  eventTypeId: string,
): Promise<CalendlySchedulingLink> => {
  const operation = 'createSchedulingLink'
  const uuid = toEventTypeUuid(eventTypeId, operation)
  const response = await calendlyRequest({
    operation,
    method: 'POST',
    path: '/scheduling_links',
    body: { max_event_count: 1, owner: eventTypeUri(uuid), owner_type: 'EventType' },
  })
  const bookingUrl = stringOf(resourceOf(operation, response, 'scheduling link'), 'booking_url')
  if (!bookingUrl || !/^https?:\/\/\S+$/i.test(bookingUrl)) {
    throw invalidResponse(
      operation,
      response,
      'a Calendly scheduling link with an http(s) booking_url',
    )
  }
  return { bookingUrl, eventTypeId: uuid }
}

/**
 * Reads the cancel and reschedule links of every invitee still booked on a
 * booking. Calendly's API cannot move a booking, so the reschedule link is
 * how an invitee moves it (Calendly also puts both links in its emails).
 *
 * @param bookingUid - The booking's uid (or its scheduled event URI).
 * @returns One entry per active invitee (empty once the booking is cancelled),
 *   or `null` when no booking has that uid.
 * @throws {TypeError} When `bookingUid` is not a Calendly booking uid or URI.
 * @throws {CalendlyApiError} When Calendly fails.
 */
export const getInviteeLinks = async (
  bookingUid: string,
): Promise<CalendlyInviteeLinks[] | null> => {
  const operation = 'getInviteeLinks'
  const uuid = toBookingUuid(bookingUid, operation)
  const { event } = await getScheduledEvent(operation, uuid)
  if (!event) return null
  const links: CalendlyInviteeLinks[] = []
  for (const invitee of await listInvitees(operation, uuid)) {
    if (!isRecord(invitee) || invitee.status !== 'active') continue
    const name = stringOf(invitee, 'name')
    const email = stringOf(invitee, 'email')
    const cancelUrl = stringOf(invitee, 'cancel_url')
    const rescheduleUrl = stringOf(invitee, 'reschedule_url')
    if (name && email && cancelUrl && rescheduleUrl)
      links.push({ name, email, cancelUrl, rescheduleUrl })
  }
  return links
}
