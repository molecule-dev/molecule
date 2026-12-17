/**
 * End-to-end through the core: the Cal.com provider bonded with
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

import { provider } from '../index.js'
import {
  calcomBooking,
  calcomEventType,
  callLines,
  respondWith,
  successResponse,
  useCalcomTestEnv,
} from './helpers.js'

describe('Cal.com bonded through @molecule/api-scheduling', () => {
  useCalcomTestEnv()

  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('implements the scheduling provider interface under the name calcom', () => {
    setProvider(provider)

    expect(requireProvider()).toBe(provider)
    expect(provider.name).toBe('calcom')
  })

  it('runs the documented flow: event types → slots → book → reschedule → read → cancel', async () => {
    setProvider(provider)
    respondWith(
      successResponse([calcomEventType()]),
      successResponse({
        '2026-12-20': [
          { start: '2026-12-20T09:00:00.000+01:00', end: '2026-12-20T09:30:00.000+01:00' },
        ],
      }),
      successResponse(calcomBooking(), 201),
      successResponse(
        calcomBooking({
          uid: 'bk_new',
          start: '2026-12-21T08:00:00.000Z',
          end: '2026-12-21T08:30:00.000Z',
        }),
        201,
      ),
      successResponse(calcomBooking({ uid: 'bk_new' })),
      successResponse(calcomBooking({ uid: 'bk_new', status: 'cancelled' })),
    )

    const intro = (await listEventTypes()).find((eventType) => eventType.slug === 'intro-call')
    expect(intro?.id).toBe('42')

    const slots = await getAvailableSlots({
      eventTypeId: intro?.id ?? '',
      start: '2026-12-20',
      end: '2026-12-21',
      timeZone: 'Europe/Rome',
    })
    const booking = await createBooking({
      eventTypeId: intro?.id ?? '',
      start: slots[0]?.start ?? '',
      attendee: { name: 'Grace Hopper', email: 'grace@example.com', timeZone: 'Europe/Rome' },
    })
    const moved = await rescheduleBooking(booking.uid, { start: '2026-12-21T08:00:00Z' })
    const current = await getBooking(moved.uid)
    await cancelBooking(moved.uid, 'No longer needed')

    expect(booking.uid).toBe('bk_7Yt2s9QfZx')
    expect(moved.uid).toBe('bk_new')
    expect(current?.status).toBe('accepted')
    expect(callLines()).toEqual([
      'GET /v2/event-types',
      'GET /v2/slots',
      'POST /v2/bookings',
      'POST /v2/bookings/bk_7Yt2s9QfZx/reschedule',
      'GET /v2/bookings/bk_new',
      'POST /v2/bookings/bk_new/cancel',
    ])
  })
})
