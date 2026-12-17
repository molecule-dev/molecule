import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import {
  AMPLITUDE_DEFAULT_GROUP_TYPE,
  AMPLITUDE_DEFAULT_SERVER_DEVICE_ID,
  AMPLITUDE_PAGE_EVENT_TYPE,
  createProvider,
  provider,
} from '../provider.js'
import type { AmplitudeEvent } from '../types.js'

const mockFetch = vi.fn<typeof fetch>()
const KEY = 'amp-key-0123456789'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const ok = (): Response =>
  new Response(
    JSON.stringify({ code: 200, events_ingested: 1, payload_size_bytes: 1, server_upload_time: 1 }),
  )

/** The request sent to one endpoint path. */
const requestTo = (path: string): RequestInit | undefined =>
  mockFetch.mock.calls.find(([url]) => String(url).endsWith(path))?.[1]

const uploadedEvents = (): AmplitudeEvent[] =>
  (JSON.parse(String(requestTo('/2/httpapi')?.body)) as { events: AmplitudeEvent[] }).events

const identification = (path: '/identify' | '/groupidentify'): unknown =>
  JSON.parse(new URLSearchParams(String(requestTo(path)?.body)).get('identification') ?? '')

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('AMPLITUDE_API_KEY', KEY)
  vi.stubEnv('AMPLITUDE_BASE_URL', '')
  vi.stubEnv('AMPLITUDE_GROUP_TYPE', '')
  mockFetch.mockImplementation(async () => ok())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('createProvider', () => {
  it('track() becomes an HTTP V2 event with ids, time, a UUID insert_id and stamped fields', async () => {
    const amplitude = createProvider({ appVersion: '2.4.0', platform: 'Node.js' })
    const at = new Date('2026-12-01T12:00:00.000Z')
    await amplitude.track({
      name: 'order.placed',
      userId: 'user_123',
      anonymousId: 'anon-device-1',
      properties: { total: 42, currency: 'USD' },
      timestamp: at,
    })
    await amplitude.flush()

    expect(String(mockFetch.mock.calls[0][0])).toBe('https://api2.amplitude.com/2/httpapi')
    expect(JSON.parse(String(requestTo('/2/httpapi')?.body)).api_key).toBe(KEY)
    const [event] = uploadedEvents()
    expect(event).toEqual({
      app_version: '2.4.0',
      platform: 'Node.js',
      event_type: 'order.placed',
      user_id: 'user_123',
      device_id: 'anon-device-1',
      time: at.getTime(),
      insert_id: expect.stringMatching(UUID),
      event_properties: { total: 42, currency: 'USD' },
    })
    await amplitude.shutdown()
  })

  it('gives every event its own insert_id, or the stable one passed in properties.insert_id', async () => {
    const amplitude = createProvider()
    await amplitude.track({ name: 'a', userId: 'user_1' })
    await amplitude.track({ name: 'b', userId: 'user_1' })
    await amplitude.track({
      name: 'order.placed',
      userId: 'user_1',
      properties: { insert_id: 'order-981-placed', total: 5 },
    })
    await amplitude.track({ name: 'c', userId: 'user_1', properties: { insert_id: 7 } })
    await amplitude.flush()
    const [a, b, stable, numeric] = uploadedEvents()
    expect(a.insert_id).toMatch(UUID)
    expect(b.insert_id).toMatch(UUID)
    expect(a.insert_id).not.toBe(b.insert_id)
    expect(stable.insert_id).toBe('order-981-placed')
    expect(stable.event_properties).toEqual({ total: 5 })
    // Not a string: left as an ordinary property, a UUID is generated.
    expect(numeric.insert_id).toMatch(UUID)
    expect(numeric.event_properties).toEqual({ insert_id: 7 })
    await amplitude.shutdown()
  })

  it('an anonymous event uses device_id; one with no identity gets the shared server device id', async () => {
    const amplitude = createProvider()
    await amplitude.track({ name: 'viewed', anonymousId: 'anon-device-1' })
    await amplitude.track({ name: 'cron.ran' })
    await amplitude.flush()
    const [anonymous, server] = uploadedEvents()
    expect(anonymous).not.toHaveProperty('user_id')
    expect(anonymous.device_id).toBe('anon-device-1')
    expect(server).not.toHaveProperty('user_id')
    expect(server.device_id).toBe(AMPLITUDE_DEFAULT_SERVER_DEVICE_ID)
    expect(server).not.toHaveProperty('event_properties')
    await amplitude.shutdown()

    const custom = createProvider({ serverDeviceId: 'billing-worker' })
    await custom.track({ name: 'cron.ran' })
    await custom.flush()
    expect(mockFetch).toHaveBeenCalledTimes(2)
    const [, init] = mockFetch.mock.calls[1]
    expect(
      (JSON.parse(String(init?.body)) as { events: AmplitudeEvent[] }).events[0].device_id,
    ).toBe('billing-worker')
    await custom.shutdown()
  })

  it('page() becomes a Page Viewed event with the page fields among its properties', async () => {
    const amplitude = createProvider()
    await amplitude.page({
      userId: 'user_1',
      name: 'Pricing',
      category: 'marketing',
      url: 'https://example.com/pricing?ref=nav',
      path: '/pricing',
      referrer: 'https://example.com/',
      properties: { experiment: 'b', name: 'overridden' },
    })
    await amplitude.flush()
    const [page] = uploadedEvents()
    expect(page).toMatchObject({
      event_type: AMPLITUDE_PAGE_EVENT_TYPE,
      user_id: 'user_1',
      event_properties: {
        experiment: 'b',
        name: 'Pricing',
        category: 'marketing',
        url: 'https://example.com/pricing?ref=nav',
        path: '/pricing',
        referrer: 'https://example.com/',
      },
    })
    expect(page.event_type).toBe('Page Viewed')
    await amplitude.shutdown()
  })

  it('identify() sends $set of traits, email and name to the Identify API', async () => {
    const amplitude = createProvider({ appVersion: '2.4.0' })
    await amplitude.identify({
      userId: 'user_123',
      email: 'ada@example.com',
      name: 'Ada',
      traits: { plan: 'pro', empty: '', missing: undefined },
    })
    await amplitude.identify({ userId: 'user_456' })
    await amplitude.flush()
    expect(String(mockFetch.mock.calls[0][0])).toBe('https://api2.amplitude.com/identify')
    expect(new URLSearchParams(String(requestTo('/identify')?.body)).get('api_key')).toBe(KEY)
    expect(identification('/identify')).toEqual([
      {
        app_version: '2.4.0',
        user_id: 'user_123',
        user_properties: { $set: { plan: 'pro', email: 'ada@example.com', name: 'Ada' } },
      },
      { app_version: '2.4.0', user_id: 'user_456' },
    ])
    await amplitude.shutdown()
  })

  it('group() sets traits on the configured group type through Group Identify', async () => {
    const amplitude = createProvider()
    await amplitude.group('acme', { plan: 'enterprise', seats: 40 })
    vi.stubEnv('AMPLITUDE_GROUP_TYPE', 'workspace')
    await amplitude.group('ws-1', { seats: 3 })
    await amplitude.flush()
    expect(identification('/groupidentify')).toEqual([
      {
        group_type: AMPLITUDE_DEFAULT_GROUP_TYPE,
        group_value: 'acme',
        group_properties: { $set: { plan: 'enterprise', seats: 40 } },
      },
      { group_type: 'workspace', group_value: 'ws-1', group_properties: { $set: { seats: 3 } } },
    ])
    expect(AMPLITUDE_DEFAULT_GROUP_TYPE).toBe('company')
    await amplitude.shutdown()
  })

  it('the groupType option beats AMPLITUDE_GROUP_TYPE, and group() without traits sends nothing', async () => {
    vi.stubEnv('AMPLITUDE_GROUP_TYPE', 'workspace')
    const amplitude = createProvider({ groupType: 'team' })
    await amplitude.group('t-1')
    await amplitude.group('t-1', {})
    await amplitude.flush()
    expect(mockFetch).not.toHaveBeenCalled()
    await amplitude.group('t-1', { name: 'Core' })
    await amplitude.flush()
    expect(identification('/groupidentify')).toEqual([
      { group_type: 'team', group_value: 't-1', group_properties: { $set: { name: 'Core' } } },
    ])
    await amplitude.shutdown()
  })

  it('every call rejects with a config.notConfigured error when AMPLITUDE_API_KEY is unset', async () => {
    vi.stubEnv('AMPLITUDE_API_KEY', '')
    const amplitude = createProvider()
    const notConfigured = { statusCode: 503, errorKey: 'config.notConfigured' }
    await expect(amplitude.track({ name: 'x', userId: 'user_1' })).rejects.toMatchObject(
      notConfigured,
    )
    await expect(amplitude.page({ path: '/' })).rejects.toMatchObject(notConfigured)
    await expect(amplitude.identify({ userId: 'user_1' })).rejects.toMatchObject(notConfigured)
    await expect(amplitude.group('acme', { plan: 'pro' })).rejects.toMatchObject(notConfigured)
    await expect(amplitude.track({ name: 'x' })).rejects.toThrow('AMPLITUDE_API_KEY')
    expect(amplitude.stats()).toEqual({ queued: 0, sent: 0, dropped: 0, pending: 0 })
    await amplitude.flush()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('reads the key and base URL on every call, so env set after creation applies', async () => {
    vi.stubEnv('AMPLITUDE_API_KEY', '')
    const amplitude = createProvider()
    await expect(amplitude.track({ name: 'x', userId: 'user_1' })).rejects.toThrow()
    vi.stubEnv('AMPLITUDE_API_KEY', 'late-key-123')
    vi.stubEnv('AMPLITUDE_BASE_URL', 'https://api.eu.amplitude.com/')
    await amplitude.track({ name: 'x', userId: 'user_1' })
    await amplitude.flush()
    expect(String(mockFetch.mock.calls[0][0])).toBe('https://api.eu.amplitude.com/2/httpapi')
    expect(JSON.parse(String(requestTo('/2/httpapi')?.body)).api_key).toBe('late-key-123')
    await amplitude.shutdown()
  })

  it('rejects a missing event name, identify userId or groupId, and an invalid timestamp, at the call', async () => {
    const amplitude = createProvider()
    await expect(amplitude.track({ name: '  ' })).rejects.toThrow(
      new TypeError('Amplitude: track() event name must be a non-empty string'),
    )
    await expect(amplitude.identify({ userId: '' })).rejects.toThrow(TypeError)
    await expect(amplitude.group('', { plan: 'pro' })).rejects.toThrow(
      'Amplitude: group() groupId must be a non-empty string',
    )
    await expect(
      amplitude.track({ name: 'x', userId: 'user_1', timestamp: new Date('not a date') }),
    ).rejects.toThrow('Amplitude: event timestamp must be a valid Date')
    expect(amplitude.stats().queued).toBe(0)
  })

  it('resolves at once even while Amplitude is unreachable', async () => {
    // A request that only ends when aborted (shutdown's deadline below).
    mockFetch.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    const amplitude = createProvider({ maxBatchEvents: 1, warn: () => {} })
    await expect(amplitude.track({ name: 'x', userId: 'user_1' })).resolves.toBeUndefined()
    await expect(amplitude.identify({ userId: 'user_1' })).resolves.toBeUndefined()
    expect(mockFetch).toHaveBeenCalled()
    await amplitude.shutdown({ deadlineMs: 0 })
    expect(amplitude.stats()).toMatchObject({ sent: 0, dropped: 2, pending: 0 })
  })

  it('passes queue options and the shutdown budget through', async () => {
    vi.useFakeTimers()
    const warn = vi.fn()
    mockFetch.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    const amplitude = createProvider({ warn, flushIntervalMs: 60_000 })
    await amplitude.track({ name: 'x', userId: 'user_1' })
    const done = amplitude.shutdown({ deadlineMs: 250 })
    await vi.advanceTimersByTimeAsync(250)
    await done
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('budget of 250 ms exhausted'), {
      lost: 1,
      pending: 1,
      deadlineMs: 250,
    })
    expect(amplitude.stats()).toEqual({ queued: 1, sent: 0, dropped: 1, pending: 0 })
  })
})

describe('provider (default instance)', () => {
  it('implements the AnalyticsProvider interface plus flush / shutdown / stats', () => {
    for (const method of ['identify', 'track', 'page', 'group', 'flush', 'shutdown', 'stats']) {
      expect(typeof provider[method as keyof typeof provider]).toBe('function')
    }
    expect(provider).not.toHaveProperty('reset')
  })

  it('is configured from env on first use and sends through the shared queue', async () => {
    await provider.track({ name: 'default.used', userId: 'user_1' })
    expect(provider.stats()).toMatchObject({ queued: 1, pending: 1 })
    await provider.flush()
    expect(uploadedEvents()[0]).toMatchObject({ event_type: 'default.used', user_id: 'user_1' })
    expect(provider.stats()).toMatchObject({ sent: 1, pending: 0 })
    await provider.shutdown()
  })
})
