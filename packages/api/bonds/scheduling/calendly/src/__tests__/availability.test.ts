/**
 * Tests for `getAvailableSlots()`: range conversion, Calendly's 31-day and
 * no-past-start constraints, the time zone of the results and input checks.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import {
  CALENDLY_MAX_SLOT_RANGE_DAYS,
  CALENDLY_START_LEAD_MS,
  CalendlyApiError,
  provider,
} from '../index.js'
import {
  callAt,
  callLines,
  EVENT_TYPE_URI,
  EVENT_TYPE_UUID,
  jsonResponse,
  mockFetch,
  NOW,
  rejectionOf,
  respondWith,
  useCalendlyTestEnv,
} from './helpers.js'

/**
 * Builds an available-times response.
 * @param starts - The `start_time` of each available slot.
 * @param extra - Extra raw collection items.
 * @returns The response.
 */
const timesResponse = (starts: string[], extra: unknown[] = []) =>
  jsonResponse(200, {
    collection: [
      ...starts.map((start) => ({
        status: 'available',
        invitees_remaining: 1,
        start_time: start,
        scheduling_url: `https://calendly.com/ada/intro-call/${start}`,
      })),
      ...extra,
    ],
  })

describe('getAvailableSlots', () => {
  useCalendlyTestEnv()

  it('reads plain dates in the time zone and returns starts in that zone, ascending', async () => {
    respondWith(timesResponse(['2026-12-20T10:00:00.000000Z', '2026-12-20T08:30:00.000000Z']))

    const slots = await provider.getAvailableSlots({
      eventTypeId: EVENT_TYPE_UUID,
      start: '2026-12-20',
      end: '2026-12-21',
      timeZone: 'Europe/Rome',
    })

    expect(slots).toEqual([
      { start: '2026-12-20T09:30:00+01:00' },
      { start: '2026-12-20T11:00:00+01:00' },
    ])
    expect(callLines()).toEqual(['GET /event_type_available_times'])
    expect(callAt(0).query).toEqual({
      event_type: EVENT_TYPE_URI,
      start_time: '2026-12-19T23:00:00.000Z',
      end_time: '2026-12-21T22:59:59.999Z',
    })
  })

  it('defaults to UTC and returns Z times', async () => {
    respondWith(timesResponse(['2026-12-20T09:00:00.000000Z']))

    const slots = await provider.getAvailableSlots({
      eventTypeId: EVENT_TYPE_UUID,
      start: '2026-12-20',
      end: '2026-12-20',
    })

    expect(slots).toEqual([{ start: '2026-12-20T09:00:00Z' }])
    expect(callAt(0).query).toMatchObject({
      start_time: '2026-12-20T00:00:00.000Z',
      end_time: '2026-12-20T23:59:59.999Z',
    })
  })

  it('takes date-times with offsets, sends them as UTC, and accepts the event type URI', async () => {
    respondWith(timesResponse([]))

    await provider.getAvailableSlots({
      eventTypeId: EVENT_TYPE_URI,
      start: '2026-12-20T09:00:00-05:00',
      end: '2026-12-20T17:00:00-05:00',
      timeZone: 'America/New_York',
    })

    expect(callAt(0).query).toEqual({
      event_type: EVENT_TYPE_URI,
      start_time: '2026-12-20T14:00:00.000Z',
      end_time: '2026-12-20T22:00:00.000Z',
    })
  })

  it('expresses slots across a DST change with the offset in force at each start', async () => {
    respondWith(timesResponse(['2027-03-27T09:00:00Z', '2027-03-29T08:00:00Z']))

    const slots = await provider.getAvailableSlots({
      eventTypeId: EVENT_TYPE_UUID,
      start: '2027-03-27',
      end: '2027-03-29',
      timeZone: 'Europe/Rome',
    })

    expect(slots).toEqual([
      { start: '2027-03-27T10:00:00+01:00' },
      { start: '2027-03-29T10:00:00+02:00' },
    ])
    expect(callAt(0).query).toMatchObject({
      start_time: '2027-03-26T23:00:00.000Z',
      end_time: '2027-03-29T21:59:59.999Z',
    })
  })

  it('moves a range that starts in the past to just after now (Calendly refuses past start times)', async () => {
    respondWith(timesResponse(['2026-12-17T16:00:00Z']))

    await provider.getAvailableSlots({
      eventTypeId: EVENT_TYPE_UUID,
      start: '2026-12-17',
      end: '2026-12-18',
    })

    expect(callAt(0).query.start_time).toBe(
      new Date(Date.parse(NOW) + CALENDLY_START_LEAD_MS).toISOString(),
    )
    expect(callAt(0).query.end_time).toBe('2026-12-18T23:59:59.999Z')
  })

  it('returns [] without a request for a range wholly in the past', async () => {
    await expect(
      provider.getAvailableSlots({
        eventTypeId: EVENT_TYPE_UUID,
        start: '2026-12-01',
        end: '2026-12-16',
      }),
    ).resolves.toEqual([])

    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reads a range longer than 31 days in 31-day windows and drops duplicates at the seams', async () => {
    respondWith(
      timesResponse(['2027-01-01T09:00:00Z', '2027-02-01T00:00:00Z']),
      timesResponse(['2027-02-01T00:00:00Z', '2027-02-10T09:00:00Z']),
    )

    const slots = await provider.getAvailableSlots({
      eventTypeId: EVENT_TYPE_UUID,
      start: '2027-01-01',
      end: '2027-02-15',
    })

    expect(slots).toEqual([
      { start: '2027-01-01T09:00:00Z' },
      { start: '2027-02-01T00:00:00Z' },
      { start: '2027-02-10T09:00:00Z' },
    ])
    expect(callAt(0).query).toMatchObject({
      start_time: '2027-01-01T00:00:00.000Z',
      end_time: '2027-02-01T00:00:00.000Z',
    })
    expect(callAt(1).query).toMatchObject({
      start_time: '2027-02-01T00:00:00.000Z',
      end_time: '2027-02-15T23:59:59.999Z',
    })
  })

  it(`reads a full ${CALENDLY_MAX_SLOT_RANGE_DAYS}-day range in three windows`, async () => {
    respondWith(timesResponse([]), timesResponse([]), timesResponse([]))

    await provider.getAvailableSlots({
      eventTypeId: EVENT_TYPE_UUID,
      start: '2027-01-01',
      end: '2027-04-03',
    })

    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it(`refuses a range longer than ${CALENDLY_MAX_SLOT_RANGE_DAYS} days before any request`, async () => {
    await expect(
      provider.getAvailableSlots({
        eventTypeId: EVENT_TYPE_UUID,
        start: '2027-01-01',
        end: '2027-04-04',
      }),
    ).rejects.toThrow(
      new TypeError(
        `getAvailableSlots covers more than ${CALENDLY_MAX_SLOT_RANGE_DAYS} days; ask for a shorter range ` +
          '(e.g. the week or month the visitor is looking at)',
      ),
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('keeps only available entries and slots inside the range', async () => {
    respondWith(
      timesResponse(
        ['2026-12-20T09:00:00Z', '2026-12-22T09:00:00Z'],
        [
          {
            status: 'unavailable',
            start_time: '2026-12-20T10:00:00Z',
            unavailability_reasons: ['busy'],
          },
        ],
      ),
    )

    await expect(
      provider.getAvailableSlots({
        eventTypeId: EVENT_TYPE_UUID,
        start: '2026-12-20',
        end: '2026-12-20',
      }),
    ).resolves.toEqual([{ start: '2026-12-20T09:00:00Z' }])
  })

  it('throws CalendlyApiError for a body that is not a list of available times', async () => {
    respondWith(jsonResponse(200, { collection: [{ status: 'available', start_time: 'soon' }] }))

    const error = await rejectionOf(() =>
      provider.getAvailableSlots({
        eventTypeId: EVENT_TYPE_UUID,
        start: '2026-12-20',
        end: '2026-12-20',
      }),
    )

    expect(error).toBeInstanceOf(CalendlyApiError)
    expect(error).toMatchObject({ operation: 'getAvailableSlots', status: 200 })
  })

  describe('input checks (before any request)', () => {
    it.each([
      ['a number', 42],
      ['a path', 'ada/intro-call'],
      ['another resource URI', 'https://api.calendly.com/users/AAAA'],
      ['an event type URI with extra segments', `${EVENT_TYPE_URI}/memberships`],
      ['an empty string', ''],
    ])('rejects %s as eventTypeId', async (_label, eventTypeId) => {
      await expect(
        provider.getAvailableSlots({ eventTypeId, start: '2026-12-20', end: '2026-12-21' }),
      ).rejects.toThrow(/getAvailableSlots eventTypeId must be a Calendly event type id/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each(['intro-call', '30min'])(
      'rejects the slug %s and says it looks like one',
      async (slug) => {
        await expect(
          provider.getAvailableSlots({ eventTypeId: slug, start: '2026-12-20', end: '2026-12-21' }),
        ).rejects.toThrow(/that looks like a slug: find the event type by slug, then pass its id/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('accepts a standard UUID as an event type id', async () => {
      respondWith(timesResponse([]))

      await provider.getAvailableSlots({
        eventTypeId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
        start: '2026-12-20',
        end: '2026-12-21',
      })

      expect(callAt(0).query.event_type).toBe(
        'https://api.calendly.com/event_types/3f2504e0-4f89-41d3-9a0c-0305e82c3301',
      )
    })

    it('rejects a bare local time as ambiguous', async () => {
      await expect(
        provider.getAvailableSlots({
          eventTypeId: EVENT_TYPE_UUID,
          start: '2026-12-20T10:00:00',
          end: '2026-12-21',
        }),
      ).rejects.toThrow(
        /getAvailableSlots start must be a date .* or an ISO 8601 date-time with an offset/,
      )
    })

    it('rejects a date that does not exist', async () => {
      await expect(
        provider.getAvailableSlots({
          eventTypeId: EVENT_TYPE_UUID,
          start: '2026-02-30',
          end: '2026-03-01',
        }),
      ).rejects.toThrow(
        new TypeError('getAvailableSlots start "2026-02-30" is not a real calendar date'),
      )
    })

    it('rejects an unknown time zone', async () => {
      await expect(
        provider.getAvailableSlots({
          eventTypeId: EVENT_TYPE_UUID,
          start: '2026-12-20',
          end: '2026-12-21',
          timeZone: 'Mars/Olympus',
        }),
      ).rejects.toThrow(/getAvailableSlots timeZone must be an IANA time zone/)
    })

    it('rejects an end before the start', async () => {
      await expect(
        provider.getAvailableSlots({
          eventTypeId: EVENT_TYPE_UUID,
          start: '2026-12-21',
          end: '2026-12-20',
        }),
      ).rejects.toThrow(/end \(2026-12-20\) is before start \(2026-12-21\)/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects missing params', async () => {
      await expect(
        provider.getAvailableSlots(
          undefined as unknown as Parameters<typeof provider.getAvailableSlots>[0],
        ),
      ).rejects.toThrow(TypeError)
    })
  })
})
