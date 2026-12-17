/**
 * Tests for the Calendly-only helpers: single-use scheduling links and each
 * invitee's own cancel / reschedule links.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { CalendlyApiError, createSchedulingLink, getInviteeLinks } from '../index.js'
import {
  calendlyEvent,
  calendlyInvitee,
  callAt,
  callLines,
  collectionResponse,
  errorResponse,
  EVENT_TYPE_URI,
  EVENT_TYPE_UUID,
  EVENT_URI,
  EVENT_UUID,
  mockFetch,
  rejectionOf,
  resourceResponse,
  respondWith,
  useCalendlyTestEnv,
} from './helpers.js'

describe('createSchedulingLink', () => {
  useCalendlyTestEnv()

  it('creates a single-use link owned by the event type', async () => {
    respondWith(
      resourceResponse(
        {
          booking_url: 'https://calendly.com/d/abcd-brv8/intro-call',
          owner: EVENT_TYPE_URI,
          owner_type: 'EventType',
        },
        201,
      ),
    )

    await expect(createSchedulingLink(EVENT_TYPE_UUID)).resolves.toEqual({
      bookingUrl: 'https://calendly.com/d/abcd-brv8/intro-call',
      eventTypeId: EVENT_TYPE_UUID,
    })
    expect(callLines()).toEqual(['POST /scheduling_links'])
    expect(callAt(0).body).toEqual({
      max_event_count: 1,
      owner: EVENT_TYPE_URI,
      owner_type: 'EventType',
    })
  })

  it('takes the event type URI as well', async () => {
    respondWith(resourceResponse({ booking_url: 'https://calendly.com/d/x/y' }, 201))

    await expect(createSchedulingLink(EVENT_TYPE_URI)).resolves.toMatchObject({
      eventTypeId: EVENT_TYPE_UUID,
    })
  })

  it('throws CalendlyApiError when the link is not an http(s) URL', async () => {
    respondWith(resourceResponse({ booking_url: 'javascript:alert(1)' }, 201))

    const error = await rejectionOf(() => createSchedulingLink(EVENT_TYPE_UUID))

    expect(error).toBeInstanceOf(CalendlyApiError)
    expect(error).toMatchObject({ operation: 'createSchedulingLink' })
  })

  it('throws the refusal for an event type the token cannot use', async () => {
    respondWith(errorResponse(403, 'Permission Denied', 'You do not have permission'))

    await expect(createSchedulingLink(EVENT_TYPE_UUID)).rejects.toMatchObject({
      status: 403,
      operation: 'createSchedulingLink',
    })
  })

  it('rejects a slug before any request', async () => {
    await expect(createSchedulingLink('intro-call')).rejects.toThrow(
      /createSchedulingLink eventTypeId/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('getInviteeLinks', () => {
  useCalendlyTestEnv()

  it('returns the cancel and reschedule links of every invitee still booked', async () => {
    respondWith(
      resourceResponse(calendlyEvent()),
      collectionResponse([
        calendlyInvitee(),
        calendlyInvitee({ name: 'Gone', email: 'gone@example.com', status: 'canceled' }),
        calendlyInvitee({ cancel_url: null }),
      ]),
    )

    await expect(getInviteeLinks(EVENT_URI)).resolves.toEqual([
      {
        name: 'Grace Hopper',
        email: 'grace@example.com',
        cancelUrl: 'https://calendly.com/cancellations/INVCCCCCCCCCCCCC',
        rescheduleUrl: 'https://calendly.com/reschedulings/INVCCCCCCCCCCCCC',
      },
    ])
    expect(callLines()).toEqual([
      `GET /scheduled_events/${EVENT_UUID}`,
      `GET /scheduled_events/${EVENT_UUID}/invitees`,
    ])
  })

  it('resolves null for an unknown booking', async () => {
    respondWith(
      errorResponse(404, 'Resource Not Found', 'The server could not find the requested resource.'),
    )

    await expect(getInviteeLinks(EVENT_UUID)).resolves.toBeNull()
    expect(callLines()).toHaveLength(1)
  })

  it('rejects a bad uid before any request', async () => {
    await expect(getInviteeLinks('bk 1')).rejects.toThrow(/getInviteeLinks bookingUid must be/)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
