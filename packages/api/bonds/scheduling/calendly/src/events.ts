/**
 * Scheduled-event reads shared by the provider and the link helpers: one
 * event (`GET /scheduled_events/{uuid}`), its invitees, and both as a booking.
 *
 * @module
 */

import type { SchedulingBooking } from '@molecule/api-scheduling'

import {
  calendlyCollection,
  calendlyRequest,
  type CalendlyResponse,
  invalidResponse,
  resourceOf,
} from './client.js'
import { mapBooking } from './mapping.js'

/** A scheduled event lookup: the response, and the event unless Calendly answered 404. */
export interface ScheduledEventLookup {
  /** The response (a 2xx, or the accepted 404). */
  response: CalendlyResponse
  /** The scheduled event resource; `undefined` on a 404. */
  event: Record<string, unknown> | undefined
}

/**
 * Reads one scheduled event; a 404 is handed back (`event` is `undefined`).
 * @param operation - The provider operation, for errors and telemetry.
 * @param uuid - The scheduled event uuid (already validated).
 * @returns The response and the event.
 * @throws {CalendlyApiError} For any other failure, or a body without a `resource`.
 */
export const getScheduledEvent = async (
  operation: string,
  uuid: string,
): Promise<ScheduledEventLookup> => {
  const response = await calendlyRequest({
    operation,
    method: 'GET',
    path: `/scheduled_events/${uuid}`,
    accept: [404],
  })
  if (response.status === 404) return { response, event: undefined }
  return { response, event: resourceOf(operation, response, 'scheduled event') }
}

/**
 * Lists every invitee of a scheduled event, earliest first.
 * @param operation - The provider operation, for errors and telemetry.
 * @param uuid - The scheduled event uuid (already validated).
 * @returns The invitee objects of every page.
 * @throws {CalendlyApiError} When Calendly fails or a page is not a collection.
 */
export const listInvitees = async (operation: string, uuid: string): Promise<unknown[]> =>
  calendlyCollection({
    operation,
    method: 'GET',
    path: `/scheduled_events/${uuid}/invitees`,
    query: { sort: 'created_at:asc' },
  })

/**
 * Reads a scheduled event and its invitees as a core booking.
 * @param operation - The provider operation, for errors and telemetry.
 * @param uuid - The scheduled event uuid (already validated).
 * @returns The booking, or `null` when Calendly answers 404.
 * @throws {CalendlyApiError} When Calendly fails or the event is not a booking.
 */
export const readBooking = async (
  operation: string,
  uuid: string,
): Promise<SchedulingBooking | null> => {
  const { response, event } = await getScheduledEvent(operation, uuid)
  if (!event) return null
  const booking = mapBooking(event, await listInvitees(operation, uuid))
  if (!booking)
    throw invalidResponse(operation, response, 'a Calendly scheduled event with uri, start and end')
  return booking
}
