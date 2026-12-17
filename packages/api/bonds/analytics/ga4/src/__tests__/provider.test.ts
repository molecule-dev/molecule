/**
 * Unit tests for the GA4 analytics provider: the AnalyticsProvider contract,
 * identity mapping, per-client batching (25 events / 130 kB per request),
 * timing, failure accounting and validation mode. `fetch` is mocked.
 */
const { trackBondFailure } = vi.hoisted(() => ({ trackBondFailure: vi.fn() }))
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure,
}))

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AnalyticsProvider } from '@molecule/api-analytics'
import { bond, unbond } from '@molecule/api-bond'

import { toGa4ClientId } from '../normalize.js'
import { createProvider, provider as defaultProvider } from '../provider.js'
import {
  GA4_MAX_BODY_BYTES,
  GA4_MAX_EVENTS_PER_REQUEST,
  Ga4ApiError,
  Ga4ValidationError,
} from '../transport.js'
import type {
  Ga4AnalyticsOptions,
  Ga4AnalyticsProvider,
  Ga4CollectRequest,
  Ga4Event,
} from '../types.js'

const SECRET = 'test-secret'
const AT = new Date('2026-12-17T12:00:00.000Z')
const AT_MICROS = AT.getTime() * 1000

const fetchMock = vi.fn<typeof fetch>()
const warn = vi.fn<NonNullable<Ga4AnalyticsOptions['warn']>>()
const created: Ga4AnalyticsProvider[] = []

const reply = (status: number, body: string | null = null): Response =>
  new Response(body, { status })

const answer = (status: number, body: string | null = null): void => {
  fetchMock.mockImplementation(() => Promise.resolve(reply(status, body)))
}

/** A provider that is shut down after the test, with warnings captured. */
const make = (options: Ga4AnalyticsOptions = {}): Ga4AnalyticsProvider => {
  const ga4 = createProvider({ warn, ...options })
  created.push(ga4)
  return ga4
}

/** Every request fetch received, in order. */
const sent = (): Array<{ url: URL; body: Ga4CollectRequest; bytes: number }> =>
  fetchMock.mock.calls.map(([input, init]) => ({
    url: new URL(String(input)),
    body: JSON.parse(String(init?.body)) as Ga4CollectRequest,
    bytes: Buffer.byteLength(String(init?.body)),
  }))

const eventNames = (request: Ga4CollectRequest): string[] =>
  (request.events ?? []).map((event) => event.name)

/** Lets queued microtasks and I/O callbacks run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('GA4_MEASUREMENT_ID', 'G-TEST123')
  vi.stubEnv('GA4_API_SECRET', SECRET)
  vi.stubEnv('GA4_BASE_URL', undefined)
  answer(204)
})

afterEach(async () => {
  await Promise.all(created.splice(0).map((ga4) => ga4.shutdown()))
  await defaultProvider.shutdown()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  fetchMock.mockReset()
  warn.mockReset()
  trackBondFailure.mockReset()
})

describe('createProvider', () => {
  it('satisfies the core AnalyticsProvider contract', async () => {
    const ga4: AnalyticsProvider = make()
    expect(typeof ga4.identify).toBe('function')
    expect(typeof ga4.track).toBe('function')
    expect(typeof ga4.page).toBe('function')
    expect(typeof ga4.group).toBe('function')
    expect(typeof ga4.flush).toBe('function')
    await expect(ga4.reset?.()).resolves.toBeUndefined()
  })

  describe('track', () => {
    it('queues the event without touching the network, then sends it on flush', async () => {
      const ga4 = make()
      await expect(
        ga4.track({
          name: 'order.placed',
          userId: 'u_123',
          properties: { value: 42, currency: 'USD' },
          timestamp: AT,
        }),
      ).resolves.toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(ga4.stats()).toEqual({ queued: 1, sent: 0, failed: 0, dropped: 0, pending: 1 })

      await ga4.flush()

      const [request] = sent()
      expect(sent()).toHaveLength(1)
      expect(`${request.url.origin}${request.url.pathname}`).toBe(
        'https://www.google-analytics.com/mp/collect',
      )
      expect(request.url.searchParams.get('measurement_id')).toBe('G-TEST123')
      expect(request.body).toEqual({
        client_id: toGa4ClientId('u_123'),
        user_id: 'u_123',
        events: [
          {
            name: 'order_placed',
            params: { value: 42, currency: 'USD' },
            timestamp_micros: AT_MICROS,
          },
        ],
      })
      expect(ga4.stats()).toEqual({ queued: 1, sent: 1, failed: 0, dropped: 0, pending: 0 })
    })

    it('normalizes event names and parameters', async () => {
      const ga4 = make()
      await ga4.track({ name: 'error', userId: 'u', properties: { 'plan.name': 'pro', n: null } })
      await ga4.track({ name: 'Signed Up!', userId: 'u', properties: { ga_x: 1 } })
      await ga4.flush()
      const [{ body }] = sent()
      expect(body.events?.map(({ name, params }) => ({ name, params }))).toEqual([
        { name: 'event_error', params: { plan_name: 'pro' } },
        { name: 'Signed_Up', params: { param_ga_x: 1 } },
      ])
    })

    it('leaves params out of an event that has none', async () => {
      const ga4 = make()
      await ga4.track({ name: 'ping', userId: 'u', timestamp: AT })
      await ga4.flush()
      expect(sent()[0].body.events).toEqual([{ name: 'ping', timestamp_micros: AT_MICROS }])
    })

    it('stamps the time it was tracked (or now for a missing / invalid timestamp)', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: AT })
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u' })
      await ga4.track({ name: 'b', userId: 'u', timestamp: new Date('nope') })
      vi.setSystemTime(AT.getTime() + 60_000)
      await ga4.flush()
      expect(sent()[0].body.events?.map((event) => event.timestamp_micros)).toEqual([
        AT_MICROS,
        AT_MICROS,
      ])
    })

    it('passes a GA client id in anonymousId through as client_id and still sends user_id', async () => {
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u_1', anonymousId: '1234567890.1700000000' })
      await ga4.flush()
      expect(sent()[0].body).toMatchObject({ client_id: '1234567890.1700000000', user_id: 'u_1' })
    })

    it('maps any other anonymousId to a stable GA client id, with no user_id', async () => {
      const ga4 = make()
      await ga4.track({ name: 'a', anonymousId: 'anon-uuid' })
      await ga4.flush()
      const { body } = sent()[0]
      expect(body.client_id).toBe(toGa4ClientId('anon-uuid'))
      expect(body).not.toHaveProperty('user_id')
    })

    it('puts calls with neither id on one shared client (defaultClientId, else "anonymous")', async () => {
      const ga4 = make()
      await ga4.track({ name: 'a' })
      await ga4.track({ name: 'b', userId: '   ' })
      await ga4.flush()
      expect(sent()).toHaveLength(1)
      expect(sent()[0].body.client_id).toBe(toGa4ClientId('anonymous'))

      fetchMock.mockClear()
      const service = make({ defaultClientId: 'billing-worker' })
      await service.track({ name: 'a' })
      await service.flush()
      expect(sent()[0].body.client_id).toBe(toGa4ClientId('billing-worker'))
    })
  })

  describe('batching', () => {
    it(`sends at most ${GA4_MAX_EVENTS_PER_REQUEST} events per request, in order`, async () => {
      const ga4 = make()
      await Promise.all(
        Array.from({ length: 60 }, (_, i) => ga4.track({ name: `e${i}`, userId: 'u' })),
      )
      await ga4.flush()

      const requests = sent()
      expect(requests.map(({ body }) => body.events?.length)).toEqual([25, 25, 10])
      expect(requests.flatMap(({ body }) => eventNames(body))).toEqual(
        Array.from({ length: 60 }, (_, i) => `e${i}`),
      )
      for (const { body } of requests) {
        expect(body).toMatchObject({ client_id: toGa4ClientId('u'), user_id: 'u' })
      }
      expect(ga4.stats()).toEqual({ queued: 60, sent: 60, failed: 0, dropped: 0, pending: 0 })
    })

    it(`sends at once when ${GA4_MAX_EVENTS_PER_REQUEST} events wait for one client`, async () => {
      const ga4 = make({ flushIntervalMs: 60_000 })
      for (let i = 0; i < 24; i++) await ga4.track({ name: `e${i}`, userId: 'u' })
      await settle()
      expect(fetchMock).not.toHaveBeenCalled()

      await ga4.track({ name: 'e24', userId: 'u' })
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      expect(sent()[0].body.events).toHaveLength(25)
    })

    it('sends one request per client and signed-in user', async () => {
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u_1' })
      await ga4.track({ name: 'b', userId: 'u_2' })
      await ga4.track({ name: 'c', userId: 'u_1', anonymousId: '111.222' })
      await ga4.track({ name: 'd', userId: 'u_1' })
      await ga4.flush()

      const requests = sent().map(({ body }) => ({
        client_id: body.client_id,
        user_id: body.user_id,
        names: eventNames(body),
      }))
      expect(requests).toEqual([
        { client_id: toGa4ClientId('u_1'), user_id: 'u_1', names: ['a', 'd'] },
        { client_id: toGa4ClientId('u_2'), user_id: 'u_2', names: ['b'] },
        { client_id: '111.222', user_id: 'u_1', names: ['c'] },
      ])
    })

    it(`splits requests to stay under ${GA4_MAX_BODY_BYTES} bytes`, async () => {
      const ga4 = make({ maxParamValueLength: 60_000 })
      for (let i = 0; i < 5; i++) {
        await ga4.track({ name: `big${i}`, userId: 'u', properties: { blob: 'x'.repeat(50_000) } })
      }
      await ga4.flush()

      const requests = sent()
      expect(requests.map(({ body }) => body.events?.length)).toEqual([2, 2, 1])
      for (const { bytes } of requests) expect(bytes).toBeLessThan(GA4_MAX_BODY_BYTES)
      expect(ga4.stats()).toMatchObject({ sent: 5, failed: 0, dropped: 0 })
    })

    it('drops (and counts) one event too large for any request, and sends the rest', async () => {
      const ga4 = make()
      const items = Array.from({ length: 1_300 }, (_, i) => ({ item_id: `${i}`.padEnd(100, 'x') }))
      await ga4.track({ name: 'small', userId: 'u' })
      await ga4.track({ name: 'huge', userId: 'u', properties: { items } })
      await ga4.flush()

      expect(sent()).toHaveLength(1)
      expect(eventNames(sent()[0].body)).toEqual(['small'])
      expect(ga4.stats()).toEqual({ queued: 2, sent: 1, failed: 0, dropped: 1, pending: 0 })
      expect(warn).toHaveBeenCalledWith(
        `Google Analytics 4: dropped an event larger than ${GA4_MAX_BODY_BYTES} bytes`,
        { event: 'huge' },
      )
    })

    it('drops (and counts) calls past maxQueueEvents without rejecting', async () => {
      const ga4 = make({ maxQueueEvents: 2 })
      await ga4.track({ name: 'a', userId: 'u' })
      await ga4.track({ name: 'b', userId: 'u' })
      await expect(ga4.track({ name: 'c', userId: 'u' })).resolves.toBeUndefined()
      expect(ga4.stats()).toMatchObject({ queued: 2, dropped: 1, pending: 2 })
      expect(warn).toHaveBeenCalledWith(
        'Google Analytics 4: queue full (2 calls); dropping new calls',
        undefined,
      )

      await ga4.flush()
      expect(eventNames(sent()[0].body)).toEqual(['a', 'b'])
    })

    it('keeps the 10 000-call default when maxQueueEvents is not a finite number', async () => {
      const ga4 = make({ maxQueueEvents: Number(undefined) })
      await Promise.all(
        Array.from({ length: 10_001 }, (_, i) => ga4.track({ name: `e${i}`, userId: 'u' })),
      )
      expect(ga4.stats()).toMatchObject({ queued: 10_000, dropped: 1 })
      await ga4.flush()
      expect(ga4.stats()).toMatchObject({ sent: 10_000, pending: 0 })
    })

    it('runs at most `concurrency` requests at a time', async () => {
      let inFlight = 0
      let most = 0
      fetchMock.mockImplementation(async () => {
        inFlight++
        most = Math.max(most, inFlight)
        await settle()
        inFlight--
        return reply(204)
      })
      const ga4 = make({ concurrency: 2.7 })
      for (let i = 0; i < 7; i++) await ga4.track({ name: 'a', userId: `u_${i}` })
      await ga4.flush()
      expect(fetchMock).toHaveBeenCalledTimes(7)
      expect(most).toBe(2)
    })

    it('still sends every request when concurrency is not a finite number', async () => {
      const ga4 = make({ concurrency: Number(undefined) })
      for (let i = 0; i < 7; i++) await ga4.track({ name: 'a', userId: `u_${i}` })
      await ga4.flush()
      expect(fetchMock).toHaveBeenCalledTimes(7)
      expect(ga4.stats()).toMatchObject({ sent: 7, failed: 0, pending: 0 })
    })
  })

  describe('flush timing', () => {
    it('sends queued events after flushIntervalMs (default 2 s)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u' })
      await vi.advanceTimersByTimeAsync(1_999)
      expect(fetchMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(ga4.stats().pending).toBe(0)
    })

    it('honors a custom flushIntervalMs, and never goes below 50 ms', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const ga4 = make({ flushIntervalMs: 10 })
      await ga4.track({ name: 'a', userId: 'u' })
      await vi.advanceTimersByTimeAsync(49)
      expect(fetchMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('keeps the 2 s default when flushIntervalMs is not a finite number', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const ga4 = make({ flushIntervalMs: Number(undefined) })
      await ga4.track({ name: 'a', userId: 'u' })
      await vi.advanceTimersByTimeAsync(1_999)
      expect(fetchMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('stops the timer on shutdown: nothing is sent twice or later', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u' })
      await ga4.shutdown()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('resolves flush with nothing queued without sending', async () => {
      const ga4 = make()
      await expect(ga4.flush()).resolves.toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  describe('identify', () => {
    it('sends traits as user properties, and never email or name', async () => {
      const ga4 = make()
      await ga4.identify({
        userId: 'u_1',
        email: 'person@example.com',
        name: 'Pat Example',
        traits: { plan: 'pro', seats: 3, user_id: 'x' },
      })
      expect(ga4.stats()).toMatchObject({ queued: 1, pending: 1 })
      await ga4.flush()

      const [{ body }] = sent()
      expect(body).toEqual({
        client_id: toGa4ClientId('u_1'),
        user_id: 'u_1',
        user_properties: {
          plan: { value: 'pro' },
          seats: { value: 3 },
          prop_user_id: { value: 'x' },
        },
      })
      const wire = JSON.stringify(body)
      expect(wire).not.toContain('person@example.com')
      expect(wire).not.toContain('Pat Example')
      expect(ga4.stats()).toMatchObject({ sent: 1 })
    })

    it('sends nothing when there are no traits', async () => {
      const ga4 = make()
      await ga4.identify({ userId: 'u_1', email: 'person@example.com' })
      await ga4.identify({ userId: 'u_1', traits: { gone: null } })
      await ga4.flush()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(ga4.stats().queued).toBe(0)
    })

    it("rides on the same user's first event request", async () => {
      const ga4 = make()
      await ga4.identify({ userId: 'u_1', traits: { plan: 'free' } })
      await ga4.track({ name: 'upgrade', userId: 'u_1', timestamp: AT })
      await ga4.identify({ userId: 'u_1', traits: { plan: 'pro', seats: 2 } })
      await ga4.flush()

      expect(sent()).toHaveLength(1)
      expect(sent()[0].body).toEqual({
        client_id: toGa4ClientId('u_1'),
        user_id: 'u_1',
        user_properties: { plan: { value: 'pro' }, seats: { value: 2 } },
        events: [{ name: 'upgrade', timestamp_micros: AT_MICROS }],
      })
      expect(ga4.stats()).toMatchObject({ queued: 3, sent: 3 })
    })

    it('puts user properties only on the first of several requests', async () => {
      const ga4 = make()
      await ga4.identify({ userId: 'u_1', traits: { plan: 'pro' } })
      await Promise.all(
        Array.from({ length: 30 }, (_, i) => ga4.track({ name: `e${i}`, userId: 'u_1' })),
      )
      await ga4.flush()
      const requests = sent()
      expect(requests).toHaveLength(2)
      expect(requests[0].body.user_properties).toEqual({ plan: { value: 'pro' } })
      expect(requests[1].body).not.toHaveProperty('user_properties')
      expect(ga4.stats()).toMatchObject({ queued: 31, sent: 31 })
    })

    it('keeps at most 25 user properties across identify calls', async () => {
      const ga4 = make()
      const traits = (from: number): Record<string, number> =>
        Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`t${from + i}`, from + i]))
      await ga4.identify({ userId: 'u', traits: traits(0) })
      await ga4.identify({ userId: 'u', traits: { ...traits(20), t0: 99 } })
      await ga4.flush()
      const props = sent()[0].body.user_properties ?? {}
      expect(Object.keys(props)).toHaveLength(25)
      expect(props.t0).toEqual({ value: 99 })
      expect(props.t24).toEqual({ value: 24 })
      expect(props.t25).toBeUndefined()
    })
  })

  describe('page', () => {
    it('sends a page_view with the page fields, own fields first', async () => {
      const ga4 = make()
      await ga4.page({
        userId: 'u_1',
        url: 'https://example.com/pricing?plan=pro',
        path: '/pricing',
        name: 'Pricing',
        referrer: 'https://google.com/',
        category: 'marketing',
        properties: { page_title: 'overridden?', 'page-path': '/other', experiment: 'b' },
      })
      await ga4.flush()

      const [event] = sent()[0].body.events ?? []
      expect(event.name).toBe('page_view')
      expect(event.params).toEqual({
        page_location: 'https://example.com/pricing?plan=pro',
        page_path: '/pricing',
        page_title: 'Pricing',
        page_referrer: 'https://google.com/',
        page_category: 'marketing',
        experiment: 'b',
      })
      expect(Object.keys(event.params ?? {}).slice(0, 5)).toEqual([
        'page_location',
        'page_path',
        'page_title',
        'page_referrer',
        'page_category',
      ])
    })

    it('lets properties fill page fields the call did not set', async () => {
      const ga4 = make()
      await ga4.page({ anonymousId: '1.2', name: '', properties: { page_title: 'From props' } })
      await ga4.flush()
      expect(sent()[0].body).toMatchObject({ client_id: '1.2' })
      expect(sent()[0].body.events?.[0].params).toEqual({ page_title: 'From props' })
    })

    it('keeps up to 256 bytes of the URL', async () => {
      const ga4 = make()
      const url = `https://example.com/${'p'.repeat(400)}`
      await ga4.page({ userId: 'u', url })
      await ga4.flush()
      expect(sent()[0].body.events?.[0].params?.page_location).toBe(url.slice(0, 256))
    })
  })

  describe('group', () => {
    it('records join_group with group_id and traits on the shared client', async () => {
      const ga4 = make()
      await ga4.group('org_42', { plan: 'enterprise', group_id: 'ignored' })
      await ga4.flush()
      const [{ body }] = sent()
      expect(body.client_id).toBe(toGa4ClientId('anonymous'))
      expect(body).not.toHaveProperty('user_id')
      expect(body.events?.[0]).toMatchObject({
        name: 'join_group',
        params: { group_id: 'org_42', plan: 'enterprise' },
      })
    })
  })

  describe('a missing secret', () => {
    it.each([['GA4_MEASUREMENT_ID'], ['GA4_API_SECRET']])(
      'makes every call reject with the config-missing error when %s is unset',
      async (key) => {
        vi.stubEnv(key, undefined)
        const ga4 = make()
        const expected = { statusCode: 503, errorKey: 'config.notConfigured' }
        await expect(ga4.track({ name: 'a', userId: 'u' })).rejects.toMatchObject(expected)
        await expect(ga4.page({ userId: 'u' })).rejects.toMatchObject(expected)
        await expect(ga4.group('g')).rejects.toMatchObject(expected)
        await expect(ga4.identify({ userId: 'u', traits: { a: 1 } })).rejects.toMatchObject(
          expected,
        )
        await expect(ga4.identify({ userId: 'u' })).rejects.toMatchObject(expected)
        await expect(ga4.track({ name: 'a' })).rejects.toThrow(new RegExp(`${key} is not set`))
        expect(ga4.stats()).toEqual({ queued: 0, sent: 0, failed: 0, dropped: 0, pending: 0 })
        await ga4.flush()
        expect(fetchMock).not.toHaveBeenCalled()
      },
    )

    it('is honored once the secret reaches the environment after creation', async () => {
      vi.stubEnv('GA4_API_SECRET', undefined)
      const ga4 = make()
      await expect(ga4.track({ name: 'a', userId: 'u' })).rejects.toThrow(/GA4_API_SECRET/)
      vi.stubEnv('GA4_API_SECRET', SECRET)
      await ga4.track({ name: 'a', userId: 'u' })
      await ga4.flush()
      expect(sent()[0].url.searchParams.get('api_secret')).toBe(SECRET)
    })

    it('rejects a malformed GA4_BASE_URL at the call site', async () => {
      vi.stubEnv('GA4_BASE_URL', 'region1.google-analytics.com')
      const ga4 = make()
      await expect(ga4.track({ name: 'a', userId: 'u' })).rejects.toThrow(/GA4_BASE_URL/)
      expect(ga4.stats().queued).toBe(0)
    })
  })

  describe('connection options', () => {
    it('sends to GA4_BASE_URL', async () => {
      vi.stubEnv('GA4_BASE_URL', 'https://region1.google-analytics.com')
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u' })
      await ga4.flush()
      const { url } = sent()[0]
      expect(`${url.origin}${url.pathname}`).toBe('https://region1.google-analytics.com/mp/collect')
    })

    it('lets the measurementId / apiSecret / baseUrl options win over the environment', async () => {
      vi.stubEnv('GA4_BASE_URL', 'https://region1.google-analytics.com')
      const ga4 = make({
        measurementId: 'G-OPTION',
        apiSecret: 'option-secret',
        baseUrl: 'https://tag.example.com',
      })
      await ga4.track({ name: 'a', userId: 'u' })
      await ga4.flush()
      const { url } = sent()[0]
      expect(`${url.origin}${url.pathname}`).toBe('https://tag.example.com/mp/collect')
      expect(url.searchParams.get('measurement_id')).toBe('G-OPTION')
      expect(url.searchParams.get('api_secret')).toBe('option-secret')
    })

    it('warns (once a minute) when the measurement ID does not start with G-', async () => {
      vi.stubEnv('GA4_MEASUREMENT_ID', '1234567890')
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u' })
      await ga4.track({ name: 'b', userId: 'u' })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toMatch(/does not start with "G-"/)
    })
  })

  describe('failures', () => {
    it('rejects flush with the first error, counts the calls as failed and warns', async () => {
      answer(500, JSON.stringify({ error: { message: `boom ${SECRET}`, status: 'INTERNAL' } }))
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u' })
      await ga4.track({ name: 'b', userId: 'u' })

      const error: unknown = await ga4.flush().catch((reason: unknown) => reason)
      expect(error).toBeInstanceOf(Ga4ApiError)
      expect(ga4.stats()).toEqual({ queued: 2, sent: 0, failed: 2, dropped: 0, pending: 0 })
      expect(warn).toHaveBeenCalledWith(
        'Google Analytics 4: a request failed; its events were not recorded',
        {
          calls: 2,
          error: 'Google Analytics 4 API error 500 (INTERNAL): boom [api_secret]',
        },
      )
      expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET)
    })

    it('still sends the other requests when one fails, and never retries', async () => {
      fetchMock
        .mockImplementationOnce(() => Promise.resolve(reply(500, '')))
        .mockImplementation(() => Promise.resolve(reply(204)))
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u_1' })
      await ga4.track({ name: 'b', userId: 'u_2' })
      await expect(ga4.flush()).rejects.toBeInstanceOf(Ga4ApiError)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(ga4.stats()).toMatchObject({ sent: 1, failed: 1, pending: 0 })

      await ga4.flush()
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('counts a network failure as failed', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'))
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u' })
      await expect(ga4.flush()).rejects.toThrow('fetch failed')
      expect(ga4.stats()).toMatchObject({ failed: 1, sent: 0 })
    })

    it('warns about each kind of failure at most once a minute', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: AT })
      answer(500, '')
      const ga4 = make()
      for (let round = 0; round < 3; round++) {
        await ga4.track({ name: 'a', userId: 'u' })
        await expect(ga4.flush()).rejects.toBeInstanceOf(Ga4ApiError)
      }
      expect(warn).toHaveBeenCalledTimes(1)

      fetchMock.mockRejectedValue(new TypeError('fetch failed'))
      await ga4.track({ name: 'a', userId: 'u' })
      await expect(ga4.flush()).rejects.toThrow('fetch failed')
      expect(warn).toHaveBeenCalledTimes(2)

      answer(500, '')
      vi.setSystemTime(AT.getTime() + 60_000)
      await ga4.track({ name: 'a', userId: 'u' })
      await expect(ga4.flush()).rejects.toBeInstanceOf(Ga4ApiError)
      expect(warn).toHaveBeenCalledTimes(3)
      expect(ga4.stats()).toMatchObject({ failed: 5 })
    })

    it('never rejects shutdown', async () => {
      answer(500, '')
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u' })
      await expect(ga4.shutdown()).resolves.toBeUndefined()
      expect(ga4.stats()).toMatchObject({ failed: 1 })
    })

    it('swallows a background flush failure (no unhandled rejection)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      answer(500, '')
      const ga4 = make()
      await ga4.track({ name: 'a', userId: 'u' })
      await vi.advanceTimersByTimeAsync(2_000)
      await vi.waitFor(() => expect(ga4.stats().failed).toBe(1))
      await expect(ga4.flush()).resolves.toBeUndefined()
    })

    it('survives a warn sink that throws', async () => {
      vi.stubEnv('GA4_MEASUREMENT_ID', 'not-g')
      const ga4 = make({
        validate: true,
        warn: () => {
          throw new Error('sink down')
        },
      })
      await expect(ga4.track({ name: 'a', userId: 'u' })).resolves.toBeUndefined()
    })
  })

  describe('warnings', () => {
    it('go to the bonded logger by default', async () => {
      const logger = {
        trace: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }
      bond('logger', logger)
      try {
        created.push(createProvider({ validate: true }))
        expect(logger.warn).toHaveBeenCalledWith(
          'Google Analytics 4: validation mode is on: requests go to the validation server and nothing is recorded',
          {},
        )
      } finally {
        unbond('logger')
      }
    })
  })

  describe('validation mode', () => {
    const valid = JSON.stringify({ validationMessages: [] })

    it('warns that nothing is recorded, and sends to the validation server', async () => {
      answer(200, valid)
      const ga4 = make({ validate: true })
      expect(warn).toHaveBeenCalledWith(
        'Google Analytics 4: validation mode is on: requests go to the validation server and nothing is recorded',
        undefined,
      )
      await ga4.track({ name: 'a', userId: 'u' })
      await ga4.flush()
      const [{ url, body }] = sent()
      expect(`${url.origin}${url.pathname}`).toBe(
        'https://www.google-analytics.com/debug/mp/collect',
      )
      expect(body.validation_behavior).toBe('ENFORCE_RECOMMENDATIONS')
      expect(ga4.stats()).toMatchObject({ sent: 1, failed: 0 })
    })

    it("rejects flush with a Ga4ValidationError listing Google's findings", async () => {
      const findings = [
        { fieldPath: 'events', description: 'Name is reserved.', validationCode: 'NAME_RESERVED' },
      ]
      answer(200, JSON.stringify({ validationMessages: findings }))
      const ga4 = make({ validate: true })
      await ga4.track({ name: 'a', userId: 'u' })
      const error: unknown = await ga4.flush().catch((reason: unknown) => reason)
      expect(error).toBeInstanceOf(Ga4ValidationError)
      expect((error as Ga4ValidationError).messages).toEqual(findings)
      expect(ga4.stats()).toMatchObject({ sent: 0, failed: 1 })
    })

    it('leaves room for validation_behavior when packing a request', async () => {
      // Two events sized so they JUST fit one request without the extra field.
      const clientId = toGa4ClientId('u')
      const empty = Buffer.byteLength(
        JSON.stringify({ client_id: clientId, user_id: 'u', events: [] }),
      )
      const eventFor = (length: number): Ga4Event => ({
        name: 'e',
        params: { p: 'x'.repeat(length) },
        timestamp_micros: AT_MICROS,
      })
      const base = Buffer.byteLength(JSON.stringify(eventFor(0)))
      const length = Math.floor((GA4_MAX_BODY_BYTES - 1 - empty) / 2) - base - 1
      const eventBytes = base + length
      const field = Buffer.byteLength(',"validation_behavior":"ENFORCE_RECOMMENDATIONS"')
      // The case is real: packed together, the validation body would be too big.
      expect(empty + 2 * (eventBytes + 1)).toBeLessThan(GA4_MAX_BODY_BYTES)
      expect(empty + 2 * eventBytes + 1 + field).toBeGreaterThanOrEqual(GA4_MAX_BODY_BYTES)

      const track = (ga4: Ga4AnalyticsProvider): Promise<void[]> =>
        Promise.all(
          [0, 1].map(() =>
            ga4.track({
              name: 'e',
              userId: 'u',
              properties: { p: 'x'.repeat(length) },
              timestamp: AT,
            }),
          ),
        )

      const recording = make({ maxParamValueLength: 200_000 })
      await track(recording)
      await recording.flush()
      expect(sent().map(({ body }) => body.events?.length)).toEqual([2])

      fetchMock.mockClear()
      answer(200, valid)
      const validating = make({ validate: true, maxParamValueLength: 200_000 })
      await track(validating)
      await expect(validating.flush()).resolves.toBeUndefined()
      const requests = sent()
      expect(requests.map(({ body }) => body.events?.length)).toEqual([1, 1])
      for (const { bytes } of requests) expect(bytes).toBeLessThan(GA4_MAX_BODY_BYTES)
      expect(validating.stats()).toMatchObject({ sent: 2, failed: 0 })
    })
  })
})

describe('provider (default instance)', () => {
  it('rejects with the config-missing error while unconfigured', async () => {
    vi.stubEnv('GA4_MEASUREMENT_ID', undefined)
    await expect(defaultProvider.track({ name: 'a', userId: 'u' })).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
    })
  })

  it('reads the environment on use and sends through one shared queue', async () => {
    const before = defaultProvider.stats().sent
    await defaultProvider.identify({ userId: 'u', traits: { plan: 'pro' } })
    await defaultProvider.track({ name: 'order.placed', userId: 'u' })
    await defaultProvider.page({ userId: 'u', url: 'https://example.com/' })
    await defaultProvider.group('org')
    await defaultProvider.flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(defaultProvider.stats().sent - before).toBe(4)
    await expect(defaultProvider.reset()).resolves.toBeUndefined()
  })
})
