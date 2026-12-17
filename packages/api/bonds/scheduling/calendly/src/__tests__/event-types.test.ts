/**
 * Tests for `listEventTypes()`: the user lookup, the query and the mapping.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { CalendlyApiError, provider } from '../index.js'
import {
  calendlyEventType,
  calendlyUser,
  callAt,
  callLines,
  collectionResponse,
  EVENT_TYPE_UUID,
  rejectionOf,
  resourceResponse,
  respondWith,
  useCalendlyTestEnv,
  USER_URI,
} from './helpers.js'

describe('listEventTypes', () => {
  useCalendlyTestEnv()

  it("lists the token owner's active event types, every page, 100 at a time", async () => {
    respondWith(
      resourceResponse(calendlyUser()),
      collectionResponse([calendlyEventType()], 'page2'),
      collectionResponse([
        calendlyEventType({
          uri: 'https://api.calendly.com/event_types/ETSECOND00000000',
          slug: 'deep-dive',
        }),
      ]),
    )

    const eventTypes = await provider.listEventTypes()

    expect(eventTypes.map((eventType) => eventType.slug)).toEqual(['intro-call', 'deep-dive'])
    expect(callLines()).toEqual(['GET /users/me', 'GET /event_types', 'GET /event_types'])
    expect(callAt(1).query).toEqual({
      user: USER_URI,
      active: 'true',
      sort: 'position:asc',
      count: '100',
    })
    expect(callAt(2).query).toMatchObject({ user: USER_URI, page_token: 'page2' })
  })

  it('maps an event type: uuid id, slug, title, description, length, hidden and booking URL', async () => {
    respondWith(
      resourceResponse(calendlyUser()),
      collectionResponse([calendlyEventType({ secret: true })]),
    )

    await expect(provider.listEventTypes()).resolves.toEqual([
      {
        id: EVENT_TYPE_UUID,
        slug: 'intro-call',
        title: 'Intro call',
        description: 'A short first call.',
        lengthMinutes: 30,
        hidden: true,
        bookingUrl: 'https://calendly.com/ada/intro-call',
      },
    ])
  })

  it('falls back to the scheduling URL for a missing slug and to the slug for a missing name', async () => {
    respondWith(
      resourceResponse(calendlyUser()),
      collectionResponse([
        calendlyEventType({
          slug: null,
          name: null,
          description_plain: null,
          scheduling_url: 'https://calendly.com/d/abcd-brv8/office-hours?back=1',
        }),
      ]),
    )

    const [eventType] = await provider.listEventTypes()

    expect(eventType).toEqual({
      id: EVENT_TYPE_UUID,
      slug: 'office-hours',
      title: 'office-hours',
      lengthMinutes: 30,
      hidden: false,
      bookingUrl: 'https://calendly.com/d/abcd-brv8/office-hours?back=1',
    })
  })

  it('lists the user named in CALENDLY_USER_URI without looking the token owner up', async () => {
    process.env.CALENDLY_USER_URI = 'https://api.calendly.com/users/MEMBERAAAAAAAAAA'
    respondWith(collectionResponse([]))

    await expect(provider.listEventTypes()).resolves.toEqual([])

    expect(callLines()).toEqual(['GET /event_types'])
    expect(callAt(0).query.user).toBe('https://api.calendly.com/users/MEMBERAAAAAAAAAA')
  })

  it('throws CalendlyApiError when an item is not an event type', async () => {
    respondWith(
      resourceResponse(calendlyUser()),
      collectionResponse([calendlyEventType({ duration: 0 })]),
    )

    const error = await rejectionOf(() => provider.listEventTypes())

    expect(error).toBeInstanceOf(CalendlyApiError)
    expect(error).toMatchObject({ operation: 'listEventTypes' })
    expect((error as Error).message).toBe(
      'Calendly listEventTypes returned a body that is not a list of Calendly event types',
    )
  })

  it('throws CalendlyApiError when an event type URI is not an event type URI', async () => {
    respondWith(
      resourceResponse(calendlyUser()),
      collectionResponse([calendlyEventType({ uri: 'https://api.calendly.com/users/X' })]),
    )

    await expect(provider.listEventTypes()).rejects.toBeInstanceOf(CalendlyApiError)
  })
})
