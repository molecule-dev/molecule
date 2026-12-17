/**
 * Tests for the booking operations: create (`POST /invitees` + read-back),
 * read, the unsupported reschedule, and cancel.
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

import { CALENDLY_TRACKING_KEYS, CalendlyApiError, provider } from '../index.js'
import {
  calendlyEvent,
  calendlyEventType,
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

/**
 * A valid booking input with fields changed.
 * @param overrides - Fields to change.
 * @returns The input.
 */
const bookingInput = (overrides: Partial<CreateBookingInput> = {}): CreateBookingInput => ({
  eventTypeId: EVENT_TYPE_UUID,
  start: '2026-12-20T10:00:00+01:00',
  attendee: { name: 'Grace Hopper', email: 'grace@example.com', timeZone: 'Europe/Rome' },
  ...overrides,
})

/**
 * Queues the responses of a successful create: the invitee, then the read-back.
 * @param event - The scheduled event read back.
 * @param invitees - Its invitees.
 */
const respondToCreate = (
  event: Record<string, unknown> = calendlyEvent(),
  invitees: Record<string, unknown>[] = [calendlyInvitee()],
): void => {
  respondWith(
    resourceResponse(calendlyInvitee(), 201),
    resourceResponse(event),
    collectionResponse(invitees),
  )
}

/** The booking the default fixtures map to. */
const expectedBooking = {
  id: EVENT_UUID,
  uid: EVENT_UUID,
  title: 'Intro call',
  status: 'accepted',
  start: '2026-12-20T09:00:00.000000Z',
  end: '2026-12-20T09:30:00.000000Z',
  eventTypeId: EVENT_TYPE_UUID,
  meetingUrl: 'https://us02web.zoom.us/j/81234567890',
  attendees: [{ name: 'Grace Hopper', email: 'grace@example.com', timeZone: 'Europe/Rome' }],
}

describe('createBooking', () => {
  useCalendlyTestEnv()

  it('books with POST /invitees in UTC, then reads the new event and its invitees back', async () => {
    respondToCreate()

    await expect(provider.createBooking(bookingInput())).resolves.toEqual(expectedBooking)

    expect(callLines()).toEqual([
      'POST /invitees',
      `GET /scheduled_events/${EVENT_UUID}`,
      `GET /scheduled_events/${EVENT_UUID}/invitees`,
    ])
    expect(callAt(0).body).toEqual({
      event_type: EVENT_TYPE_URI,
      start_time: '2026-12-20T09:00:00.000Z',
      invitee: { name: 'Grace Hopper', email: 'grace@example.com', timezone: 'Europe/Rome' },
    })
    expect(callAt(2).query).toEqual({ sort: 'created_at:asc', count: '100' })
  })

  it('sends guests, the phone as text_reminder_number and tracking metadata with every tracking key', async () => {
    respondToCreate()

    await provider.createBooking(
      bookingInput({
        attendee: {
          name: '  Grace Hopper ',
          email: ' grace@example.com ',
          timeZone: 'Europe/Rome',
          language: 'it',
          phoneNumber: '+39 06 1234 5678',
        },
        guests: ['ada@example.com'],
        metadata: { utm_source: 'pricing-page', utm_campaign: 2026, utm_term: null },
      }),
    )

    expect(callAt(0).body).toEqual({
      event_type: EVENT_TYPE_URI,
      start_time: '2026-12-20T09:00:00.000Z',
      invitee: {
        name: 'Grace Hopper',
        email: 'grace@example.com',
        timezone: 'Europe/Rome',
        text_reminder_number: '+39 06 1234 5678',
      },
      event_guests: ['ada@example.com'],
      tracking: {
        utm_campaign: '2026',
        utm_source: 'pricing-page',
        utm_medium: null,
        utm_content: null,
        utm_term: null,
        salesforce_uuid: null,
      },
    })
  })

  it('leaves out an empty guest list and metadata that sets nothing', async () => {
    respondToCreate()

    await provider.createBooking(bookingInput({ guests: [], metadata: { utm_source: undefined } }))

    expect(callAt(0).body).not.toHaveProperty('event_guests')
    expect(callAt(0).body).not.toHaveProperty('tracking')
  })

  describe('location', () => {
    it.each([
      'zoom_conference',
      'google_conference',
      'microsoft_teams_conference',
      'webex_conference',
      'gotomeeting_conference',
      'inbound_call',
    ])('sends %s as its kind', async (kind) => {
      respondToCreate()

      await provider.createBooking(bookingInput({ location: kind }))

      expect(callAt(0).body).toMatchObject({ location: { kind } })
      expect(callLines()[0]).toBe('POST /invitees')
    })

    it("books 'physical' at the address the organizer set on the event type", async () => {
      respondWith(
        resourceResponse(
          calendlyEventType({
            locations: [
              { kind: 'zoom_conference' },
              { kind: 'physical', location: '1 Main St, Springfield' },
            ],
          }),
        ),
      )
      respondToCreate()

      await provider.createBooking(bookingInput({ location: 'physical' }))

      expect(callLines().slice(0, 2)).toEqual([
        `GET /event_types/${EVENT_TYPE_UUID}`,
        'POST /invitees',
      ])
      expect(callAt(1).body).toMatchObject({
        location: { kind: 'physical', location: '1 Main St, Springfield' },
      })
    })

    it("sends 'custom' without text when the organizer set none", async () => {
      respondWith(resourceResponse(calendlyEventType({ locations: [{ kind: 'custom' }] })))
      respondToCreate()

      await provider.createBooking(bookingInput({ location: 'custom' }))

      expect(callAt(1).body).toMatchObject({ location: { kind: 'custom' } })
    })

    it('refuses a kind the event type does not offer, naming the kinds it does', async () => {
      respondWith(resourceResponse(calendlyEventType({ locations: [{ kind: 'zoom_conference' }] })))

      await expect(provider.createBooking(bookingInput({ location: 'physical' }))).rejects.toThrow(
        new TypeError(
          "createBooking location 'physical' is not offered by this event type; it offers 'zoom_conference'",
        ),
      )
      expect(callLines()).toEqual([`GET /event_types/${EVENT_TYPE_UUID}`])
    })

    it("sends the attendee's phone for 'outbound_call'", async () => {
      respondToCreate()

      await provider.createBooking(
        bookingInput({
          location: 'outbound_call',
          attendee: {
            name: 'Grace Hopper',
            email: 'grace@example.com',
            timeZone: 'Europe/Rome',
            phoneNumber: '+14155550100',
          },
        }),
      )

      expect(callAt(0).body).toMatchObject({
        location: { kind: 'outbound_call', location: '+14155550100' },
      })
    })

    it("refuses 'outbound_call' without a phone number", async () => {
      await expect(
        provider.createBooking(bookingInput({ location: 'outbound_call' })),
      ).rejects.toThrow(/location 'outbound_call' needs attendee.phoneNumber/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it("sends any other text as the attendee's own location", async () => {
      respondToCreate()

      await provider.createBooking(bookingInput({ location: ' Café Roma, Via Appia 1 ' }))

      expect(callAt(0).body).toMatchObject({
        location: { kind: 'ask_invitee', location: 'Café Roma, Via Appia 1' },
      })
    })

    it("refuses a bare 'ask_invitee' (it needs the attendee's text)", async () => {
      await expect(
        provider.createBooking(bookingInput({ location: 'ask_invitee' })),
      ).rejects.toThrow(/'ask_invitee' needs the attendee's own text/)
    })
  })

  describe('input checks (before any request)', () => {
    it.each([
      ['no input', undefined, /createBooking input must be an object/],
      ['a slug', { eventTypeId: 'intro-call' }, /looks like a slug/],
      ['a numeric id', { eventTypeId: 42 }, /eventTypeId must be a Calendly event type id/],
      [
        'a bare local time',
        { start: '2026-12-20T10:00:00' },
        /createBooking start must be an ISO 8601 date-time/,
      ],
      ['no attendee', { attendee: undefined }, /attendee must be an object/],
      [
        'an attendee without a name',
        { attendee: { name: ' ', email: 'grace@example.com', timeZone: 'UTC' } },
        /attendee.name must be a non-empty string/,
      ],
      [
        'a bad email',
        { attendee: { name: 'Grace', email: 'grace', timeZone: 'UTC' } },
        /attendee.email must be an email address/,
      ],
      [
        'a bad time zone',
        { attendee: { name: 'Grace', email: 'grace@example.com', timeZone: 'CET+1' } },
        /attendee.timeZone must be an IANA time zone/,
      ],
      [
        'a local phone number',
        {
          attendee: {
            name: 'Grace',
            email: 'grace@example.com',
            timeZone: 'UTC',
            phoneNumber: '555-0100',
          },
        },
        /attendee.phoneNumber must be a phone number in international format/,
      ],
      [
        'an empty language',
        { attendee: { name: 'Grace', email: 'grace@example.com', timeZone: 'UTC', language: '' } },
        /attendee.language must be a non-empty string/,
      ],
      ['guests that are not a list', { guests: 'ada@example.com' }, /guests must be an array/],
      ['a bad guest email', { guests: ['ada'] }, /guests\[0\] must be an email address/],
      [
        'more than 10 guests',
        { guests: Array.from({ length: 11 }, (_, index) => `guest${index}@example.com`) },
        /guests has 11 emails; Calendly takes at most 10/,
      ],
      ['an empty location', { location: '' }, /location must be a non-empty string/],
      ['metadata that is not an object', { metadata: ['x'] }, /metadata must be an object/],
      [
        'a non-tracking metadata key',
        { metadata: { orderId: 'ord_123' } },
        /metadata.orderId cannot be stored: Calendly keeps only its tracking fields .* keyed by the returned booking.uid/,
      ],
      [
        'a nested metadata value',
        { metadata: { utm_source: { a: 1 } } },
        /metadata.utm_source must be a string/,
      ],
    ])('rejects %s', async (_label, overrides, message) => {
      const input =
        overrides === undefined ? undefined : bookingInput(overrides as Partial<CreateBookingInput>)

      await expect(provider.createBooking(input as CreateBookingInput)).rejects.toThrow(message)
      await expect(provider.createBooking(input as CreateBookingInput)).rejects.toBeInstanceOf(
        TypeError,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('lists every tracking key in the metadata error', async () => {
      const error = await rejectionOf(() =>
        provider.createBooking(bookingInput({ metadata: { orderId: 'x' } })),
      )

      for (const key of CALENDLY_TRACKING_KEYS) expect((error as Error).message).toContain(key)
    })
  })

  describe('failures', () => {
    it('throws the refusal without a read-back when Calendly refuses the booking', async () => {
      respondWith(
        errorResponse(400, 'Invalid Argument', 'The supplied parameters are invalid.', [
          { parameter: 'start_time', message: 'is not available' },
        ]),
      )

      const error = await rejectionOf(() => provider.createBooking(bookingInput()))

      expect(error).toBeInstanceOf(CalendlyApiError)
      expect(error).toMatchObject({ status: 400, title: 'Invalid Argument', bookingUid: undefined })
      expect(callLines()).toEqual(['POST /invitees'])
    })

    it('reports a created booking whose read-back failed with its uid, so it is never booked twice', async () => {
      respondWith(
        resourceResponse(calendlyInvitee(), 201),
        errorResponse(
          500,
          'Internal Server Error',
          'The server encountered an unexpected condition.',
        ),
      )

      const error = await rejectionOf(() => provider.createBooking(bookingInput()))

      expect(error).toBeInstanceOf(CalendlyApiError)
      expect(error).toMatchObject({ operation: 'createBooking', bookingUid: EVENT_UUID })
      expect((error as Error).message).toBe(
        `Calendly created booking ${EVENT_UUID} but reading it back failed — do not book again; ` +
          `read it later with getBooking('${EVENT_UUID}')`,
      )
      expect((error as Error).cause).toMatchObject({ status: 500 })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'scheduling-calendly',
        operation: 'createBooking',
        error: { name: 'CalendlyReadBackFailed' },
      })
    })

    it('reports a created booking that reads back as 404 with its uid', async () => {
      respondWith(
        resourceResponse(calendlyInvitee(), 201),
        errorResponse(
          404,
          'Resource Not Found',
          'The server could not find the requested resource.',
        ),
      )

      const error = await rejectionOf(() => provider.createBooking(bookingInput()))

      expect(error).toBeInstanceOf(CalendlyApiError)
      expect(error).toMatchObject({ bookingUid: EVENT_UUID })
      expect(error).not.toHaveProperty('cause')
    })

    it('throws CalendlyApiError when the created invitee names no scheduled event', async () => {
      respondWith(resourceResponse(calendlyInvitee({ event: null }), 201))

      const error = await rejectionOf(() => provider.createBooking(bookingInput()))

      expect(error).toBeInstanceOf(CalendlyApiError)
      expect((error as Error).message).toBe(
        'Calendly createBooking returned a body that is not a Calendly invitee with its scheduled event URI',
      )
    })
  })
})

describe('getBooking', () => {
  useCalendlyTestEnv()

  it('reads the scheduled event and its invitees', async () => {
    respondWith(resourceResponse(calendlyEvent()), collectionResponse([calendlyInvitee()]))

    await expect(provider.getBooking(EVENT_UUID)).resolves.toEqual(expectedBooking)
    expect(callLines()).toEqual([
      `GET /scheduled_events/${EVENT_UUID}`,
      `GET /scheduled_events/${EVENT_UUID}/invitees`,
    ])
  })

  it('takes the scheduled event URI (a webhook payload.event) as the uid', async () => {
    respondWith(resourceResponse(calendlyEvent()), collectionResponse([calendlyInvitee()]))

    await expect(provider.getBooking(EVENT_URI)).resolves.toMatchObject({ uid: EVENT_UUID })
    expect(callLines()[0]).toBe(`GET /scheduled_events/${EVENT_UUID}`)
  })

  it('resolves null on a 404 without reading invitees or reporting a failure', async () => {
    respondWith(
      errorResponse(404, 'Resource Not Found', 'The server could not find the requested resource.'),
    )

    await expect(provider.getBooking(EVENT_UUID)).resolves.toBeNull()
    expect(callLines()).toHaveLength(1)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws on a 403 (not allowed to view), never null', async () => {
    respondWith(errorResponse(403, 'Permission Denied', 'You are not allowed to view this event'))

    await expect(provider.getBooking(EVENT_UUID)).rejects.toMatchObject({ status: 403 })
  })

  it.each([
    ['cancelled', { status: 'canceled' }, [{}], 'cancelled'],
    [
      'moved by an invitee',
      { status: 'canceled' },
      [{ status: 'canceled', rescheduled: true }],
      'rescheduled',
    ],
    ['in a state Calendly adds later', { status: 'tentative' }, [{}], 'pending'],
  ])('maps an event %s', async (_label, event, invitees, status) => {
    respondWith(
      resourceResponse(calendlyEvent(event)),
      collectionResponse(invitees.map((invitee) => calendlyInvitee(invitee))),
    )

    await expect(provider.getBooking(EVENT_UUID)).resolves.toMatchObject({ status })
  })

  it('lists only invitees still booked on an active event, and everyone on a cancelled one', async () => {
    const invitees = [
      calendlyInvitee({ name: 'Grace Hopper', status: 'canceled' }),
      calendlyInvitee({ name: 'Ada Lovelace', email: 'ada@example.com', timezone: null }),
    ]
    respondWith(
      resourceResponse(calendlyEvent({ invitees_counter: { total: 2, active: 1, limit: 5 } })),
      collectionResponse(invitees),
      resourceResponse(calendlyEvent({ status: 'canceled' })),
      collectionResponse(invitees),
    )

    const active = await provider.getBooking(EVENT_UUID)
    const cancelled = await provider.getBooking(EVENT_UUID)

    expect(active?.attendees).toEqual([
      { name: 'Ada Lovelace', email: 'ada@example.com', timeZone: 'UTC' },
    ])
    expect(cancelled?.attendees.map((attendee) => attendee.name)).toEqual([
      'Grace Hopper',
      'Ada Lovelace',
    ])
  })

  it('maps split names, phone, tracking metadata and a custom-location URL', async () => {
    respondWith(
      resourceResponse(
        calendlyEvent({
          name: null,
          location: { type: 'custom', location: 'https://meet.example.com/room' },
        }),
      ),
      collectionResponse([
        calendlyInvitee({
          name: null,
          first_name: 'Grace',
          last_name: 'Hopper',
          text_reminder_number: '+14155550100',
          tracking: {
            utm_campaign: null,
            utm_source: 'pricing-page',
            utm_medium: null,
            utm_content: null,
            utm_term: null,
            salesforce_uuid: null,
          },
        }),
      ]),
    )

    await expect(provider.getBooking(EVENT_UUID)).resolves.toMatchObject({
      title: '',
      meetingUrl: 'https://meet.example.com/room',
      attendees: [
        {
          name: 'Grace Hopper',
          email: 'grace@example.com',
          timeZone: 'Europe/Rome',
          phoneNumber: '+14155550100',
        },
      ],
      metadata: { utm_source: 'pricing-page' },
    })
  })

  it('reports no meetingUrl for a physical location or a conference without a link yet', async () => {
    respondWith(
      resourceResponse(calendlyEvent({ location: { type: 'physical', location: '1 Main St' } })),
      collectionResponse([calendlyInvitee()]),
      resourceResponse(
        calendlyEvent({ location: { type: 'zoom', status: 'processing', join_url: null } }),
      ),
      collectionResponse([calendlyInvitee()]),
    )

    expect(await provider.getBooking(EVENT_UUID)).not.toHaveProperty('meetingUrl')
    expect(await provider.getBooking(EVENT_UUID)).not.toHaveProperty('meetingUrl')
  })

  it('reads every page of invitees', async () => {
    respondWith(
      resourceResponse(calendlyEvent()),
      collectionResponse([calendlyInvitee()], 'next'),
      collectionResponse([calendlyInvitee({ name: 'Ada Lovelace', email: 'ada@example.com' })]),
    )

    const booking = await provider.getBooking(EVENT_UUID)

    expect(booking?.attendees).toHaveLength(2)
    expect(callAt(2).query).toMatchObject({ page_token: 'next' })
  })

  it('throws CalendlyApiError for an event without start and end', async () => {
    respondWith(resourceResponse(calendlyEvent({ start_time: null })), collectionResponse([]))

    await expect(provider.getBooking(EVENT_UUID)).rejects.toBeInstanceOf(CalendlyApiError)
  })

  it.each([42, '', 'not a uid', 'https://api.calendly.com/event_types/AAAA'])(
    'rejects %j as a booking uid before any request',
    async (uid) => {
      await expect(provider.getBooking(uid as string)).rejects.toThrow(
        /getBooking bookingUid must be/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )
})

describe('rescheduleBooking', () => {
  useCalendlyTestEnv()

  it("always rejects without a request: Calendly's API cannot move a booking", async () => {
    const error = await rejectionOf(() =>
      provider.rescheduleBooking(EVENT_UUID, { start: '2026-12-21T09:00:00Z' }),
    )

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/Calendly's API has no way to move a booking/)
    expect((error as Error).message).toMatch(/getInviteeLinks\(uid\)/)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('cancelBooking', () => {
  useCalendlyTestEnv()

  it('reads the event, then cancels it with the reason', async () => {
    respondWith(
      resourceResponse(calendlyEvent()),
      resourceResponse(
        { canceled_by: 'Ada', reason: 'No longer needed', canceler_type: 'host' },
        201,
      ),
    )

    await expect(provider.cancelBooking(EVENT_UUID, 'No longer needed')).resolves.toBeUndefined()

    expect(callLines()).toEqual([
      `GET /scheduled_events/${EVENT_UUID}`,
      `POST /scheduled_events/${EVENT_UUID}/cancellation`,
    ])
    expect(callAt(1).body).toEqual({ reason: 'No longer needed' })
  })

  it('sends an empty body without a reason', async () => {
    respondWith(resourceResponse(calendlyEvent()), resourceResponse({}, 201))

    await provider.cancelBooking(EVENT_URI)

    expect(callAt(1).body).toEqual({})
  })

  it('resolves for an already-cancelled booking without a second cancellation', async () => {
    respondWith(resourceResponse(calendlyEvent({ status: 'canceled' })))

    await expect(provider.cancelBooking(EVENT_UUID)).resolves.toBeUndefined()
    expect(callLines()).toEqual([`GET /scheduled_events/${EVENT_UUID}`])
  })

  it('refuses a group event with more than one active invitee (Calendly would cancel it for all)', async () => {
    respondWith(
      resourceResponse(calendlyEvent({ invitees_counter: { total: 4, active: 3, limit: 10 } })),
    )

    await expect(provider.cancelBooking(EVENT_UUID)).rejects.toThrow(
      /booking EVBBBBBBBBBBBBBB is a group event with 3 active invitees/,
    )
    expect(callLines()).toHaveLength(1)
  })

  it('resolves when Calendly answers 403 because a concurrent request already cancelled it', async () => {
    respondWith(
      resourceResponse(calendlyEvent()),
      errorResponse(403, 'Permission Denied', 'Event is already canceled'),
      resourceResponse(calendlyEvent({ status: 'canceled' })),
    )

    await expect(provider.cancelBooking(EVENT_UUID)).resolves.toBeUndefined()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws the 403 for an event in the past', async () => {
    respondWith(
      resourceResponse(calendlyEvent()),
      errorResponse(403, 'Permission Denied', 'Event in the past'),
      resourceResponse(calendlyEvent()),
    )

    const error = await rejectionOf(() => provider.cancelBooking(EVENT_UUID))

    expect(error).toBeInstanceOf(CalendlyApiError)
    expect(error).toMatchObject({
      status: 403,
      title: 'Permission Denied',
      operation: 'cancelBooking',
    })
    expect((error as Error).message).toBe(
      'Calendly API error 403 (Permission Denied) during cancelBooking: Event in the past',
    )
  })

  it('throws the original 403 when the read-back fails too', async () => {
    respondWith(
      resourceResponse(calendlyEvent()),
      errorResponse(403, 'Permission Denied', 'You are not allowed to cancel this event'),
      errorResponse(500, 'Internal Server Error', 'oops'),
    )

    await expect(provider.cancelBooking(EVENT_UUID)).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining('You are not allowed to cancel this event'),
    })
  })

  it('throws a 404 for an unknown uid instead of resolving', async () => {
    respondWith(
      errorResponse(404, 'Resource Not Found', 'The server could not find the requested resource.'),
    )

    await expect(provider.cancelBooking(EVENT_UUID)).rejects.toMatchObject({
      status: 404,
      operation: 'cancelBooking',
    })
    expect(callLines()).toHaveLength(1)
  })

  it('rejects a bad uid or reason before any request', async () => {
    await expect(provider.cancelBooking('')).rejects.toThrow(/cancelBooking bookingUid must be/)
    await expect(provider.cancelBooking(EVENT_UUID, '  ')).rejects.toThrow(
      /cancelBooking reason must be/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
