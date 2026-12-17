/**
 * Tests for createBooking(), getBooking(), rescheduleBooking() and cancelBooking().
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import type { CreateBookingInput } from '@molecule/api-scheduling'

import { CalcomApiError, provider } from '../index.js'
import {
  calcomBooking,
  callAt,
  callLines,
  errorResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  successResponse,
  useCalcomTestEnv,
} from './helpers.js'

const attendee = { name: 'Grace Hopper', email: 'grace@example.com', timeZone: 'Europe/Rome' }

const input: CreateBookingInput = {
  eventTypeId: '42',
  start: '2026-12-20T09:00:00.000+01:00',
  attendee,
}

const mappedBooking = {
  id: '9001',
  uid: 'bk_7Yt2s9QfZx',
  title: 'Intro call between Ada Lovelace and Grace Hopper',
  status: 'accepted',
  start: '2026-12-20T08:00:00.000Z',
  end: '2026-12-20T08:30:00.000Z',
  eventTypeId: '42',
  meetingUrl: 'https://app.cal.com/video/bk_7Yt2s9QfZx',
  attendees: [
    { name: 'Grace Hopper', email: 'grace@example.com', timeZone: 'Europe/Rome', language: 'it' },
  ],
  metadata: { orderId: 'ord_123' },
}

describe('createBooking', () => {
  useCalcomTestEnv()

  it('POSTs /bookings with the bookings API version, a UTC start and a numeric event type id', async () => {
    respondWith(successResponse(calcomBooking(), 201))

    await expect(provider.createBooking(input)).resolves.toEqual(mappedBooking)

    expect(callLines()).toEqual(['POST /v2/bookings'])
    const call = callAt(0)
    expect(call.headers.get('cal-api-version')).toBe('2024-08-13')
    expect(call.body).toEqual({
      start: '2026-12-20T08:00:00.000Z',
      eventTypeId: 42,
      attendee: { name: 'Grace Hopper', email: 'grace@example.com', timeZone: 'Europe/Rome' },
    })
  })

  it('sends guests, language, phone number, location and string metadata when given', async () => {
    respondWith(successResponse(calcomBooking(), 201))

    await provider.createBooking({
      ...input,
      eventTypeId: 42,
      attendee: { ...attendee, language: 'it', phoneNumber: '+390612345678' },
      guests: [' ada@example.com '],
      location: 'google-meet',
      metadata: { orderId: 'ord_123', seats: 3, vip: true, legacy: null, skip: undefined },
    })

    expect(callAt(0).body).toEqual({
      start: '2026-12-20T08:00:00.000Z',
      eventTypeId: 42,
      attendee: {
        name: 'Grace Hopper',
        email: 'grace@example.com',
        timeZone: 'Europe/Rome',
        language: 'it',
        phoneNumber: '+390612345678',
      },
      guests: ['ada@example.com'],
      location: { type: 'integration', integration: 'google-meet' },
      metadata: { orderId: 'ord_123', seats: '3', vip: 'true' },
    })
  })

  it.each([
    ['an organizer location kind', 'address', { type: 'address' }],
    ['the organizer default app', 'organizersDefaultApp', { type: 'organizersDefaultApp' }],
    ['a conferencing slug', 'zoom', { type: 'integration', integration: 'zoom' }],
    [
      'free text',
      'Cafe Roma, Via Appia 1',
      { type: 'attendeeDefined', location: 'Cafe Roma, Via Appia 1' },
    ],
  ])('maps %s to the Cal.com location object', async (_label, location, expected) => {
    respondWith(successResponse(calcomBooking(), 201))

    await provider.createBooking({ ...input, location })

    expect((callAt(0).body as Record<string, unknown>).location).toEqual(expected)
  })

  it('leaves empty guests and empty metadata out of the body', async () => {
    respondWith(successResponse(calcomBooking(), 201))

    await provider.createBooking({ ...input, guests: [], metadata: { gone: null } })

    expect(callAt(0).body).not.toHaveProperty('guests')
    expect(callAt(0).body).not.toHaveProperty('metadata')
  })

  it('returns the earliest occurrence of a recurring booking', async () => {
    respondWith(
      successResponse(
        [
          calcomBooking({
            uid: 'bk_week2',
            start: '2026-12-27T08:00:00.000Z',
            end: '2026-12-27T08:30:00.000Z',
          }),
          calcomBooking({ uid: 'bk_week1' }),
        ],
        201,
      ),
    )

    const booking = await provider.createBooking(input)

    expect(booking.uid).toBe('bk_week1')
    expect(booking.start).toBe('2026-12-20T08:00:00.000Z')
  })

  it('maps a pending booking (host confirmation required) as pending', async () => {
    respondWith(successResponse(calcomBooking({ status: 'pending' }), 201))

    await expect(provider.createBooking(input)).resolves.toMatchObject({ status: 'pending' })
  })

  it('throws a reported CalcomApiError when the slot is taken', async () => {
    respondWith(errorResponse(400, 'BadRequestException', 'no_available_users_found_error'))

    const error = await rejectionOf(() => provider.createBooking(input))

    expect(error).toBeInstanceOf(CalcomApiError)
    expect(error).toMatchObject({
      status: 400,
      code: 'BadRequestException',
      operation: 'createBooking',
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'scheduling-calcom',
      operation: 'createBooking',
      error: { name: 'CalcomHttp400' },
      detail: 'BadRequestException',
    })
  })

  it('throws a reported CalcomApiError when the created booking has no uid', async () => {
    respondWith(successResponse(calcomBooking({ uid: undefined }), 201))

    await expect(provider.createBooking(input)).rejects.toThrow(
      'Cal.com createBooking returned a body that is not a Cal.com booking',
    )
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'CalcomInvalidResponse' } }),
    )
  })

  describe('input checks (before any request)', () => {
    it.each([
      [
        'a bare local start',
        { start: '2026-12-20T09:00:00' },
        /start must be an ISO 8601 date-time with an offset or Z/,
      ],
      ['a date-only start', { start: '2026-12-20' }, /start must be an ISO 8601 date-time/],
      ['a slug as eventTypeId', { eventTypeId: 'intro-call' }, /never the slug/],
      ['an attendee without a name', { attendee: { ...attendee, name: ' ' } }, /attendee\.name/],
      [
        'an attendee without an email',
        { attendee: { ...attendee, email: 'grace' } },
        /attendee\.email must be an email/,
      ],
      [
        'an attendee with an unknown zone',
        { attendee: { ...attendee, timeZone: 'CET+1' } },
        /attendee\.timeZone/,
      ],
      ['an empty language', { attendee: { ...attendee, language: '' } }, /attendee\.language/],
      ['guests that are not a list', { guests: 'ada@example.com' }, /guests must be an array/],
      ['a guest that is not an email', { guests: ['ada'] }, /guests\[0\] must be an email/],
      ['an empty location', { location: '' }, /location must be a non-empty string/],
      ['metadata that is an array', { metadata: ['x'] }, /metadata must be an object/],
      [
        'a nested metadata value',
        { metadata: { cart: { items: 2 } } },
        /metadata\.cart must be a string, number or boolean/,
      ],
      [
        'a metadata key over 40 characters',
        { metadata: { ['k'.repeat(41)]: 'v' } },
        /40-character limit/,
      ],
      [
        'a metadata value over 500 characters',
        { metadata: { note: 'v'.repeat(501) } },
        /500-character limit/,
      ],
      [
        'more than 50 metadata keys',
        { metadata: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 'v'])) },
        /51 keys; Cal\.com stores at most 50/,
      ],
    ])('rejects %s with a TypeError', async (_label, change, message) => {
      const error = await rejectionOf(() =>
        provider.createBooking({ ...input, ...(change as Partial<CreateBookingInput>) }),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects a missing input or attendee with a TypeError instead of crashing', async () => {
      await expect(
        provider.createBooking(undefined as unknown as CreateBookingInput),
      ).rejects.toBeInstanceOf(TypeError)
      await expect(
        provider.createBooking({
          ...input,
          attendee: undefined as unknown as CreateBookingInput['attendee'],
        }),
      ).rejects.toThrow(/attendee must be an object/)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})

describe('getBooking', () => {
  useCalcomTestEnv()

  it('GETs /bookings/{uid} with the bookings API version and maps the booking', async () => {
    respondWith(successResponse(calcomBooking()))

    await expect(provider.getBooking('bk_7Yt2s9QfZx')).resolves.toEqual(mappedBooking)
    expect(callLines()).toEqual(['GET /v2/bookings/bk_7Yt2s9QfZx'])
    expect(callAt(0).headers.get('cal-api-version')).toBe('2024-08-13')
  })

  it('resolves null on a 404 without reporting a failure', async () => {
    respondWith(
      errorResponse(404, 'NotFoundException', 'Booking with uid=bk_missing was not found'),
    )

    await expect(provider.getBooking('bk_missing')).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('percent-encodes the uid as one path segment', async () => {
    respondWith(successResponse(calcomBooking()))

    await provider.getBooking('a/b?c')

    expect(callAt(0).path).toBe('/v2/bookings/a%2Fb%3Fc')
  })

  it.each([
    [
      'an old booking that was moved',
      { status: 'cancelled', rescheduledToUid: 'bk_new' },
      'rescheduled',
    ],
    ['a cancelled booking', { status: 'cancelled' }, 'cancelled'],
    ['a declined booking', { status: 'rejected' }, 'rejected'],
    ['a live instant meeting', { status: 'awaiting_host' }, 'accepted'],
    ['a status Cal.com adds later', { status: 'on_hold' }, 'pending'],
  ])('maps %s', async (_label, overrides, status) => {
    respondWith(successResponse(calcomBooking(overrides)))

    await expect(provider.getBooking('bk_7Yt2s9QfZx')).resolves.toMatchObject({ status })
  })

  it('uses an http(s) location as the meeting URL when meetingUrl is absent, and never a non-URL', async () => {
    respondWith(
      successResponse(
        calcomBooking({ meetingUrl: undefined, location: 'https://meet.google.com/abc-defg-hij' }),
      ),
      successResponse(calcomBooking({ meetingUrl: undefined, location: 'integrations:zoom' })),
    )

    await expect(provider.getBooking('bk_1')).resolves.toMatchObject({
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
    })
    await expect(provider.getBooking('bk_2')).resolves.not.toHaveProperty('meetingUrl')
  })

  it('falls back to the deprecated eventTypeId and drops attendees without an email', async () => {
    respondWith(
      successResponse(
        calcomBooking({
          eventType: undefined,
          eventTypeId: 7,
          metadata: {},
          attendees: [
            { name: 'Hidden' },
            {
              name: 'Lin',
              email: 'lin@example.com',
              timeZone: 'Asia/Tokyo',
              phoneNumber: '+81312345678',
            },
          ],
        }),
      ),
    )

    const booking = await provider.getBooking('bk_1')

    expect(booking).toMatchObject({ eventTypeId: '7' })
    expect(booking).not.toHaveProperty('metadata')
    expect(booking?.attendees).toEqual([
      {
        name: 'Lin',
        email: 'lin@example.com',
        timeZone: 'Asia/Tokyo',
        phoneNumber: '+81312345678',
      },
    ])
  })

  it('throws a reported error for a 403 instead of resolving null', async () => {
    respondWith(errorResponse(403, 'ForbiddenException', 'not your booking'))

    await expect(provider.getBooking('bk_1')).rejects.toMatchObject({ status: 403 })
    expect(trackBondFailure).toHaveBeenCalled()
  })

  it.each([[''], ['bk 1'], [undefined], [42]])(
    'rejects %j as a uid with a TypeError',
    async (uid) => {
      await expect(provider.getBooking(uid as string)).rejects.toThrow(
        /bookingUid must be the booking's uid/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )
})

describe('rescheduleBooking', () => {
  useCalcomTestEnv()

  it('POSTs /bookings/{uid}/reschedule with a UTC start and the reason, and returns the NEW booking', async () => {
    respondWith(
      successResponse(
        calcomBooking({
          uid: 'bk_new',
          start: '2026-12-21T09:00:00.000Z',
          end: '2026-12-21T09:30:00.000Z',
          rescheduledFromUid: 'bk_7Yt2s9QfZx',
        }),
        201,
      ),
    )

    const moved = await provider.rescheduleBooking('bk_7Yt2s9QfZx', {
      start: '2026-12-21T10:00:00+01:00',
      reason: 'Conflict at work',
    })

    expect(moved).toMatchObject({
      uid: 'bk_new',
      status: 'accepted',
      start: '2026-12-21T09:00:00.000Z',
    })
    expect(callLines()).toEqual(['POST /v2/bookings/bk_7Yt2s9QfZx/reschedule'])
    expect(callAt(0).headers.get('cal-api-version')).toBe('2024-08-13')
    expect(callAt(0).body).toEqual({
      start: '2026-12-21T09:00:00.000Z',
      reschedulingReason: 'Conflict at work',
    })
  })

  it('leaves the reason out when absent', async () => {
    respondWith(successResponse(calcomBooking({ uid: 'bk_new' }), 201))

    await provider.rescheduleBooking('bk_7Yt2s9QfZx', { start: '2026-12-21T09:00:00Z' })

    expect(callAt(0).body).toEqual({ start: '2026-12-21T09:00:00.000Z' })
  })

  it('throws a reported CalcomApiError when Cal.com refuses to move the booking', async () => {
    respondWith(errorResponse(400, 'BadRequestException', 'Booking is already cancelled'))

    await expect(
      provider.rescheduleBooking('bk_7Yt2s9QfZx', { start: '2026-12-21T09:00:00Z' }),
    ).rejects.toMatchObject({ status: 400, operation: 'rescheduleBooking' })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'rescheduleBooking', error: { name: 'CalcomHttp400' } }),
    )
  })

  it('rejects a bare local start, an empty reason and missing params before any request', async () => {
    await expect(provider.rescheduleBooking('bk_1', { start: '2026-12-21 09:00' })).rejects.toThrow(
      /rescheduleBooking start must be an ISO 8601 date-time/,
    )
    await expect(
      provider.rescheduleBooking('bk_1', { start: '2026-12-21T09:00:00Z', reason: '' }),
    ).rejects.toThrow(/rescheduleBooking reason must be a non-empty string/)
    await expect(
      provider.rescheduleBooking('bk_1', undefined as unknown as { start: string }),
    ).rejects.toBeInstanceOf(TypeError)
    await expect(
      provider.rescheduleBooking('', { start: '2026-12-21T09:00:00Z' }),
    ).rejects.toBeInstanceOf(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('cancelBooking', () => {
  useCalcomTestEnv()

  it('POSTs /bookings/{uid}/cancel with the reason and resolves undefined', async () => {
    respondWith(successResponse(calcomBooking({ status: 'cancelled' })))

    await expect(
      provider.cancelBooking('bk_7Yt2s9QfZx', 'No longer needed'),
    ).resolves.toBeUndefined()
    expect(callLines()).toEqual(['POST /v2/bookings/bk_7Yt2s9QfZx/cancel'])
    expect(callAt(0).headers.get('cal-api-version')).toBe('2024-08-13')
    expect(callAt(0).body).toEqual({ cancellationReason: 'No longer needed' })
  })

  it('sends an empty JSON body when there is no reason', async () => {
    respondWith(successResponse(calcomBooking({ status: 'cancelled' })))

    await provider.cancelBooking('bk_7Yt2s9QfZx')

    expect(callAt(0).body).toEqual({})
  })

  it('resolves when Cal.com refuses because the booking is already cancelled, without reporting a failure', async () => {
    respondWith(
      errorResponse(400, 'BadRequestException', 'Booking is already cancelled'),
      successResponse(calcomBooking({ status: 'cancelled' })),
    )

    await expect(provider.cancelBooking('bk_7Yt2s9QfZx')).resolves.toBeUndefined()
    expect(callLines()).toEqual([
      'POST /v2/bookings/bk_7Yt2s9QfZx/cancel',
      'GET /v2/bookings/bk_7Yt2s9QfZx',
    ])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws the refusal when the old uid was RESCHEDULED (its meeting moved, it is not cancelled)', async () => {
    respondWith(
      errorResponse(400, 'BadRequestException', 'Booking was rescheduled to bk_new'),
      successResponse(calcomBooking({ status: 'cancelled', rescheduledToUid: 'bk_new' })),
    )

    const error = await rejectionOf(() => provider.cancelBooking('bk_7Yt2s9QfZx'))

    expect(error).toBeInstanceOf(CalcomApiError)
    expect(error).toMatchObject({ status: 400, operation: 'cancelBooking' })
    expect((error as Error).message).toContain('rescheduled to bk_new')
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'cancelBooking', error: { name: 'CalcomHttp400' } }),
    )
  })

  it('throws the refusal when the booking is still accepted', async () => {
    respondWith(
      errorResponse(400, 'BadRequestException', 'cancellationReason is required'),
      successResponse(calcomBooking({ status: 'accepted' })),
    )

    await expect(provider.cancelBooking('bk_7Yt2s9QfZx')).rejects.toThrow(
      /cancellationReason is required/,
    )
  })

  it('throws the original refusal when the read-back fails too', async () => {
    respondWith(errorResponse(409, 'ConflictException', 'Conflict'))
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

    await expect(provider.cancelBooking('bk_7Yt2s9QfZx')).rejects.toMatchObject({
      status: 409,
      code: 'ConflictException',
      operation: 'cancelBooking',
    })
  })

  it('throws the original refusal when the read-back finds no booking', async () => {
    respondWith(
      errorResponse(410, 'GoneException', 'Gone'),
      errorResponse(404, 'NotFoundException', 'Not found'),
    )

    await expect(provider.cancelBooking('bk_7Yt2s9QfZx')).rejects.toMatchObject({ status: 410 })
  })

  it('throws a 404 directly without a read-back', async () => {
    respondWith(errorResponse(404, 'NotFoundException', 'Booking not found'))

    await expect(provider.cancelBooking('bk_missing')).rejects.toMatchObject({ status: 404 })
    expect(callLines()).toEqual(['POST /v2/bookings/bk_missing/cancel'])
  })

  it('rejects an invalid uid or empty reason before any request', async () => {
    await expect(provider.cancelBooking('')).rejects.toBeInstanceOf(TypeError)
    await expect(provider.cancelBooking('bk_1', '  ')).rejects.toThrow(/cancelBooking reason/)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
