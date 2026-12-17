/**
 * Tests for listEventTypes() and getAvailableSlots().
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { CalcomApiError, provider } from '../index.js'
import {
  calcomEventType,
  callAt,
  callLines,
  mockFetch,
  rejectionOf,
  respondWith,
  successResponse,
  useCalcomTestEnv,
} from './helpers.js'

describe('listEventTypes', () => {
  useCalcomTestEnv()

  it('GETs /event-types with the event-types API version and maps every event type', async () => {
    respondWith(
      successResponse([
        calcomEventType(),
        calcomEventType({
          id: 43,
          slug: 'deep-dive',
          title: 'Deep dive',
          lengthInMinutes: 60,
          description: '',
          hidden: true,
          bookingUrl: undefined,
        }),
      ]),
    )

    await expect(provider.listEventTypes()).resolves.toEqual([
      {
        id: '42',
        slug: 'intro-call',
        title: 'Intro call',
        description: 'A short first call.',
        lengthMinutes: 30,
        hidden: false,
        bookingUrl: 'https://cal.com/ada/intro-call',
      },
      { id: '43', slug: 'deep-dive', title: 'Deep dive', lengthMinutes: 60, hidden: true },
    ])
    expect(callLines()).toEqual(['GET /v2/event-types'])
    expect(callAt(0).headers.get('cal-api-version')).toBe('2026-06-12')
    expect(callAt(0).query).toEqual({})
  })

  it('returns an empty list when the account has no event types', async () => {
    respondWith(successResponse([]))

    await expect(provider.listEventTypes()).resolves.toEqual([])
  })

  it('throws a reported CalcomApiError for the legacy grouped shape instead of returning nothing', async () => {
    respondWith(successResponse({ eventTypeGroups: [{ eventTypes: [calcomEventType()] }] }))

    const error = await rejectionOf(() => provider.listEventTypes())

    expect(error).toBeInstanceOf(CalcomApiError)
    expect((error as Error).message).toBe(
      'Cal.com listEventTypes returned a body that is not a list of Cal.com event types',
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'scheduling-calcom',
      operation: 'listEventTypes',
      error: { name: 'CalcomInvalidResponse' },
    })
  })

  it('throws when an event type lacks a required field', async () => {
    respondWith(successResponse([calcomEventType({ lengthInMinutes: undefined })]))

    await expect(provider.listEventTypes()).rejects.toBeInstanceOf(CalcomApiError)
  })

  it('throws when the body has no data envelope', async () => {
    respondWith(new Response('[]', { status: 200 }))

    await expect(provider.listEventTypes()).rejects.toThrow(/\{ status, data \} envelope/)
  })
})

describe('getAvailableSlots', () => {
  useCalcomTestEnv()

  it('GETs /slots in range format with the slots API version and flattens the days in order', async () => {
    respondWith(
      successResponse({
        '2026-12-21': [
          { start: '2026-12-21T09:00:00.000+01:00', end: '2026-12-21T09:30:00.000+01:00' },
        ],
        '2026-12-20': [
          { start: '2026-12-20T10:00:00.000+01:00', end: '2026-12-20T10:30:00.000+01:00' },
          { start: '2026-12-20T09:00:00.000+01:00', end: '2026-12-20T09:30:00.000+01:00' },
        ],
      }),
    )

    const slots = await provider.getAvailableSlots({
      eventTypeId: '42',
      start: '2026-12-20',
      end: '2026-12-21',
      timeZone: 'Europe/Rome',
    })

    expect(slots).toEqual([
      { start: '2026-12-20T09:00:00.000+01:00', end: '2026-12-20T09:30:00.000+01:00' },
      { start: '2026-12-20T10:00:00.000+01:00', end: '2026-12-20T10:30:00.000+01:00' },
      { start: '2026-12-21T09:00:00.000+01:00', end: '2026-12-21T09:30:00.000+01:00' },
    ])
    expect(callLines()).toEqual(['GET /v2/slots'])
    expect(callAt(0).headers.get('cal-api-version')).toBe('2024-09-04')
    expect(callAt(0).query).toEqual({
      eventTypeId: '42',
      start: '2026-12-20',
      end: '2026-12-21',
      timeZone: 'Europe/Rome',
      format: 'range',
    })
  })

  it('converts date-times with an offset to UTC and leaves timeZone out when absent', async () => {
    respondWith(successResponse({}))

    await provider.getAvailableSlots({
      eventTypeId: 42,
      start: '2026-12-20T09:00:00+01:00',
      end: '2026-12-20T18:00:00Z',
    })

    expect(callAt(0).query).toEqual({
      eventTypeId: '42',
      start: '2026-12-20T08:00:00.000Z',
      end: '2026-12-20T18:00:00.000Z',
      format: 'range',
    })
  })

  it('reads a date-only end as the end of that day, so a same-day range from a time is valid', async () => {
    respondWith(successResponse({}))

    await provider.getAvailableSlots({
      eventTypeId: 42,
      start: '2026-12-20T09:00:00Z',
      end: '2026-12-20',
    })

    expect(callAt(0).query).toMatchObject({ start: '2026-12-20T09:00:00.000Z', end: '2026-12-20' })
  })

  it('returns an empty list when Cal.com reports no free day', async () => {
    respondWith(successResponse({}))

    await expect(
      provider.getAvailableSlots({ eventTypeId: 42, start: '2026-12-20', end: '2026-12-20' }),
    ).resolves.toEqual([])
  })

  it('accepts the default format, where each slot may be a bare start string', async () => {
    respondWith(
      successResponse({
        '2026-12-20': ['2026-12-20T09:00:00.000Z', { start: '2026-12-20T08:00:00.000Z' }],
      }),
    )

    await expect(
      provider.getAvailableSlots({ eventTypeId: 42, start: '2026-12-20', end: '2026-12-20' }),
    ).resolves.toEqual([
      { start: '2026-12-20T08:00:00.000Z' },
      { start: '2026-12-20T09:00:00.000Z' },
    ])
  })

  it('throws a reported CalcomApiError when a slot has no readable start', async () => {
    respondWith(successResponse({ '2026-12-20': [{ end: '2026-12-20T09:30:00.000Z' }] }))

    const error = await rejectionOf(() =>
      provider.getAvailableSlots({ eventTypeId: 42, start: '2026-12-20', end: '2026-12-20' }),
    )

    expect(error).toBeInstanceOf(CalcomApiError)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'getAvailableSlots',
        error: { name: 'CalcomInvalidResponse' },
      }),
    )
  })

  it('throws when the data is not a date-keyed map', async () => {
    respondWith(successResponse([{ start: '2026-12-20T09:00:00.000Z' }]))

    await expect(
      provider.getAvailableSlots({ eventTypeId: 42, start: '2026-12-20', end: '2026-12-20' }),
    ).rejects.toBeInstanceOf(CalcomApiError)
  })

  describe('input checks (before any request)', () => {
    const base = { eventTypeId: 42, start: '2026-12-20', end: '2026-12-21' }

    it.each([
      ['a slug', 'intro-call'],
      ['zero', 0],
      ['a negative id', -4],
      ['a fraction', 4.5],
      ['an empty string', ''],
      ['a signed string', '+42'],
      ['undefined', undefined],
    ])(
      'rejects %s as eventTypeId with a TypeError naming listEventTypes',
      async (_label, eventTypeId) => {
        await expect(
          provider.getAvailableSlots({ ...base, eventTypeId: eventTypeId as string }),
        ).rejects.toThrow(/eventTypeId must be a Cal\.com event type id.*listEventTypes\(\)/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it.each([
      ['a bare local time', '2026-12-20T09:00:00'],
      ['a US date', '12/20/2026'],
      ['an impossible date', '2026-02-30'],
      ['a number', 1766217600000],
    ])('rejects %s as start', async (_label, start) => {
      await expect(
        provider.getAvailableSlots({ ...base, start: start as string }),
      ).rejects.toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects a range whose end is before its start', async () => {
      await expect(
        provider.getAvailableSlots({ ...base, start: '2026-12-21', end: '2026-12-20' }),
      ).rejects.toThrow(/end \(2026-12-20\) is before start \(2026-12-21\)/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects an unknown time zone', async () => {
      await expect(provider.getAvailableSlots({ ...base, timeZone: 'Rome' })).rejects.toThrow(
        /timeZone must be an IANA time zone/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects missing params with a TypeError instead of crashing', async () => {
      await expect(
        provider.getAvailableSlots(
          undefined as unknown as Parameters<typeof provider.getAvailableSlots>[0],
        ),
      ).rejects.toBeInstanceOf(TypeError)
    })
  })
})
