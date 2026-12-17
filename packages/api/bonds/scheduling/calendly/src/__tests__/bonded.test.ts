/**
 * End-to-end through the core: the Calendly provider bonded with
 * `@molecule/api-scheduling`'s `setProvider()` and driven by its convenience
 * functions, against a recorded `fetch`.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  cancelBooking,
  createBooking,
  getAvailableSlots,
  getBooking,
  listEventTypes,
  requireProvider,
  rescheduleBooking,
  setProvider,
} from '@molecule/api-scheduling'

import { getInviteeLinks, provider } from '../index.js'
import {
  calendlyEvent,
  calendlyEventType,
  calendlyInvitee,
  calendlyUser,
  callLines,
  collectionResponse,
  EVENT_TYPE_UUID,
  EVENT_UUID,
  jsonResponse,
  resourceResponse,
  respondWith,
  useCalendlyTestEnv,
} from './helpers.js'

describe('Calendly bonded through @molecule/api-scheduling', () => {
  useCalendlyTestEnv()

  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('implements the scheduling provider interface under the name calendly', () => {
    setProvider(provider)

    expect(requireProvider()).toBe(provider)
    expect(provider.name).toBe('calendly')
  })

  it('runs the documented flow: event types → slots → book → read → links → cancel', async () => {
    setProvider(provider)
    respondWith(
      resourceResponse(calendlyUser()),
      collectionResponse([calendlyEventType()]),
      jsonResponse(200, {
        collection: [
          { status: 'available', invitees_remaining: 1, start_time: '2026-12-20T09:00:00.000000Z' },
        ],
      }),
      resourceResponse(calendlyInvitee(), 201),
      resourceResponse(calendlyEvent()),
      collectionResponse([calendlyInvitee()]),
      resourceResponse(calendlyEvent()),
      collectionResponse([calendlyInvitee()]),
      resourceResponse(calendlyEvent()),
      collectionResponse([calendlyInvitee()]),
      resourceResponse(calendlyEvent()),
      resourceResponse(
        { canceled_by: 'Ada Lovelace', reason: 'No longer needed', canceler_type: 'host' },
        201,
      ),
    )

    const intro = (await listEventTypes()).find((eventType) => eventType.slug === 'intro-call')
    expect(intro?.id).toBe(EVENT_TYPE_UUID)

    const slots = await getAvailableSlots({
      eventTypeId: intro?.id ?? '',
      start: '2026-12-20',
      end: '2026-12-21',
      timeZone: 'Europe/Rome',
    })
    expect(slots).toEqual([{ start: '2026-12-20T10:00:00+01:00' }])

    const booking = await createBooking({
      eventTypeId: intro?.id ?? '',
      start: slots[0]?.start ?? '',
      attendee: { name: 'Grace Hopper', email: 'grace@example.com', timeZone: 'Europe/Rome' },
    })
    const current = await getBooking(booking.uid)
    const [links] = (await getInviteeLinks(booking.uid)) ?? []
    await expect(rescheduleBooking(booking.uid, { start: '2026-12-21T09:00:00Z' })).rejects.toThrow(
      /no way to move a booking/,
    )
    await cancelBooking(booking.uid, 'No longer needed')

    expect(booking.uid).toBe(EVENT_UUID)
    expect(current?.status).toBe('accepted')
    expect(links?.rescheduleUrl).toBe('https://calendly.com/reschedulings/INVCCCCCCCCCCCCC')
    expect(callLines()).toEqual([
      'GET /users/me',
      'GET /event_types',
      'GET /event_type_available_times',
      'POST /invitees',
      `GET /scheduled_events/${EVENT_UUID}`,
      `GET /scheduled_events/${EVENT_UUID}/invitees`,
      `GET /scheduled_events/${EVENT_UUID}`,
      `GET /scheduled_events/${EVENT_UUID}/invitees`,
      `GET /scheduled_events/${EVENT_UUID}`,
      `GET /scheduled_events/${EVENT_UUID}/invitees`,
      `GET /scheduled_events/${EVENT_UUID}`,
      `POST /scheduled_events/${EVENT_UUID}/cancellation`,
    ])
  })
})
