import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createProvider,
  DEFAULT_MAX_BREADCRUMBS,
  LIB_NAME,
  LIB_VERSION,
  MAX_BREADCRUMBS,
} from '../provider.js'
import { API_KEY, ENDPOINT, sentBody, stubFetch } from './helpers.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

describe('createProvider configuration', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('returns a no-op provider and warns once without an API key', async () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: '  ' })

    expect(provider.captureException(new Error('x'))).toBeUndefined()
    expect(provider.captureMessage('m')).toBeUndefined()
    provider.addBreadcrumb?.({ message: 'b' })
    provider.setUser?.({ id: 'u' })
    provider.setTag?.('k', 'v')
    expect(() => provider.installGlobalHandlers?.()()).not.toThrow()
    await expect(provider.flush?.()).resolves.toBe(true)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('VITE_POSTHOG_KEY')
  })

  it('refuses a personal API key, which is a secret', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: ['phx', 'personalSecret'].join('_') })

    expect(provider.captureException(new Error('x'))).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(String(warn.mock.calls[0][0])).toContain('personal API key (phx_)')
  })

  it('refuses an unusable host', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY, host: 'eu.i.posthog.com' })

    expect(provider.captureException(new Error('x'))).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(String(warn.mock.calls[0][0])).toContain('PostHog host "eu.i.posthog.com" is not valid')
  })

  it('posts to PostHog Cloud US by default, or to the given region or proxy', async () => {
    const fetchMock = stubFetch()
    createProvider({ apiKey: API_KEY }).captureMessage('us')
    createProvider({ apiKey: API_KEY, host: 'https://eu.i.posthog.com' }).captureMessage('eu')
    createProvider({ apiKey: API_KEY, host: '/ingest' }).captureMessage('proxy')

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      ENDPOINT,
      'https://eu.i.posthog.com/capture/?compression=base64',
      '/ingest/capture/?compression=base64',
    ])
    expect(warn).not.toHaveBeenCalled()
  })

  it('warns once about an out-of-range sampleRate and clamps it', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY, sampleRate: 5 })
    provider.captureMessage('a')
    provider.captureMessage('b')

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('sampleRate must be a number from 0 to 1')
  })
})

describe('PostHog provider events', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('sends a $exception event with the API key, UUID, anonymous id and exception list', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 11, 17, 12, 0, 0))
    vi.stubGlobal('location', {
      href: 'https://app.example.com/orders/7?tab=items',
      host: 'app.example.com',
      pathname: '/orders/7',
    })
    vi.stubGlobal('navigator', { userAgent: 'TestBrowser/1.0' })
    const fetchMock = stubFetch()
    const provider = createProvider({
      apiKey: API_KEY,
      release: '1.2.3',
      environment: 'production',
    })
    const error = new TypeError('x is undefined')
    error.stack = 'TypeError: x is undefined\n    at run (https://app.example.com/a.js:3:4)'

    const id = provider.captureException(error)
    await provider.flush?.()

    expect(id).toMatch(UUID)
    const body = sentBody(fetchMock)
    expect(body).toEqual({
      api_key: API_KEY,
      event: '$exception',
      uuid: id,
      distinct_id: expect.stringMatching(UUID),
      timestamp: '2026-12-17T12:00:00.000Z',
      properties: {
        $exception_list: [
          {
            type: 'TypeError',
            value: 'x is undefined',
            mechanism: { type: 'generic', handled: true, synthetic: false, exception_id: 0 },
            stacktrace: {
              type: 'raw',
              frames: [
                {
                  platform: 'web:javascript',
                  filename: 'https://app.example.com/a.js',
                  function: 'run',
                  lineno: 3,
                  colno: 4,
                  in_app: true,
                },
              ],
            },
          },
        ],
        $exception_level: 'error',
        $lib: LIB_NAME,
        $lib_version: LIB_VERSION,
        $current_url: 'https://app.example.com/orders/7?tab=items',
        $host: 'app.example.com',
        $pathname: '/orders/7',
        $raw_user_agent: 'TestBrowser/1.0',
        $process_person_profile: false,
        release: '1.2.3',
        environment: 'production',
      },
    })
    expect(body.distinct_id).not.toBe(id)
  })

  it('keeps one anonymous id for every event of the provider', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })
    provider.captureMessage('one')
    provider.captureMessage('two')

    expect(sentBody(fetchMock, 0).distinct_id).toBe(sentBody(fetchMock, 1).distinct_id)
    expect(sentBody(fetchMock, 0).uuid).not.toBe(sentBody(fetchMock, 1).uuid)
  })

  it('truncates a very long user agent like PostHog does', () => {
    vi.stubGlobal('navigator', { userAgent: 'U'.repeat(1500) })
    const fetchMock = stubFetch()
    createProvider({ apiKey: API_KEY }).captureMessage('m')

    const userAgent = String(sentBody(fetchMock).properties.$raw_user_agent)
    expect(userAgent).toHaveLength(1000)
    expect(userAgent.endsWith('...')).toBe(true)
  })

  it('sends messages as a synthetic Message exception at the given level', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })
    provider.captureMessage('Payment retried', 'warning')
    provider.captureMessage('Odd level', 'loud' as never)

    const first = sentBody(fetchMock, 0).properties
    expect(first.$exception_level).toBe('warning')
    expect(first.$exception_list).toEqual([
      {
        type: 'Message',
        value: 'Payment retried',
        mechanism: { type: 'generic', handled: true, synthetic: true, exception_id: 0 },
      },
    ])
    expect(sentBody(fetchMock, 1).properties.$exception_level).toBe('info')
  })

  it('identifies a user by id, with email and username as person properties', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })
    provider.setUser?.({ id: 'u-1', email: 'ada@example.com' })
    provider.captureMessage('identified')
    provider.captureMessage('override', 'info', { user: { username: 'ada' } })
    provider.setUser?.(null)
    provider.captureMessage('logged out')

    const identified = sentBody(fetchMock, 0)
    expect(identified.distinct_id).toBe('u-1')
    expect(identified.properties.$set).toEqual({ email: 'ada@example.com' })
    expect(identified.properties).not.toHaveProperty('$process_person_profile')

    expect(sentBody(fetchMock, 1).properties.$set).toEqual({
      email: 'ada@example.com',
      username: 'ada',
    })

    const anonymous = sentBody(fetchMock, 2)
    expect(anonymous.distinct_id).toMatch(UUID)
    expect(anonymous.properties.$process_person_profile).toBe(false)
    expect(anonymous.properties).not.toHaveProperty('$set')
  })

  it('treats a user without an id as anonymous', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })
    provider.setUser?.({ email: 'ada@example.com' })
    provider.captureMessage('m')

    const body = sentBody(fetchMock)
    expect(body.distinct_id).toMatch(UUID)
    expect(body.properties.$process_person_profile).toBe(false)
    expect(JSON.stringify(body)).not.toContain('ada@example.com')
  })

  it('sends tags as top-level properties and context under its own names', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY, tags: { app: 'web', feature: 'default' } })
    provider.setTag?.('region', 'eu')
    provider.setTag?.('plan', 'pro')

    provider.captureException(new Error('boom'), {
      tags: { feature: 'checkout' },
      extra: { orderId: 'o-9', attempt: 2 },
      route: '/orders/:id',
      componentStack: '\n    at Checkout',
    })

    const { properties } = sentBody(fetchMock)
    expect(properties).toMatchObject({
      app: 'web',
      feature: 'checkout',
      region: 'eu',
      plan: 'pro',
      extra: { orderId: 'o-9', attempt: 2 },
      route: '/orders/:id',
      component_stack: '\n    at Checkout',
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it('drops a tag named like a provider property and warns once per name', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY, release: '1.0.0' })
    provider.setTag?.('release', 'tag-release')
    provider.setTag?.('$lib', 'spoofed')

    provider.captureMessage('one')
    provider.captureMessage('two')

    const { properties } = sentBody(fetchMock)
    expect(properties.release).toBe('1.0.0')
    expect(properties.$lib).toBe(LIB_NAME)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[0][0])).toContain('The tag "release"')
    expect(String(warn.mock.calls[1][0])).toContain('The tag "$lib"')
  })

  it('treats a __proto__ tag as data, not a prototype change', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })
    provider.captureMessage('m', 'info', { tags: JSON.parse('{"__proto__": "x"}') as never })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(Object.prototype).not.toHaveProperty('x')
  })

  describe('breadcrumbs', () => {
    it('sends breadcrumbs oldest first with ISO timestamps and default levels', () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.UTC(2026, 0, 1))
      const fetchMock = stubFetch()
      const provider = createProvider({ apiKey: API_KEY })
      provider.addBreadcrumb?.({ category: 'ui.click', message: 'Checkout' })
      provider.addBreadcrumb?.({
        timestamp: Date.UTC(2025, 11, 31),
        category: 'http',
        level: 'warning',
        data: { status: 500 },
      })
      provider.addBreadcrumb?.({ timestamp: 1e20, message: 'out of range' })

      provider.captureMessage('m')

      expect(sentBody(fetchMock).properties.breadcrumbs).toEqual([
        {
          timestamp: '2026-01-01T00:00:00.000Z',
          level: 'info',
          category: 'ui.click',
          message: 'Checkout',
        },
        {
          timestamp: '2025-12-31T00:00:00.000Z',
          level: 'warning',
          category: 'http',
          data: { status: 500 },
        },
        { timestamp: '2026-01-01T00:00:00.000Z', level: 'info', message: 'out of range' },
      ])
      expect(warn).not.toHaveBeenCalled()
    })

    it('keeps only the newest maxBreadcrumbs, clamped into range', () => {
      const fetchMock = stubFetch()
      const small = createProvider({ apiKey: API_KEY, maxBreadcrumbs: 2 })
      for (let index = 1; index <= 4; index++) small.addBreadcrumb?.({ message: `step ${index}` })
      small.captureMessage('small')

      const large = createProvider({ apiKey: API_KEY, maxBreadcrumbs: 10_000 })
      for (let index = 0; index < MAX_BREADCRUMBS + 5; index++)
        large.addBreadcrumb?.({ message: 'x' })
      large.captureMessage('large')

      const fallback = createProvider({ apiKey: API_KEY })
      for (let index = 0; index < 60; index++) fallback.addBreadcrumb?.({ message: 'x' })
      fallback.captureMessage('fallback')

      const crumbs = (index: number): unknown[] =>
        sentBody(fetchMock, index).properties.breadcrumbs as unknown[]
      expect(crumbs(0)).toEqual([
        expect.objectContaining({ message: 'step 3' }),
        expect.objectContaining({ message: 'step 4' }),
      ])
      expect(crumbs(1)).toHaveLength(MAX_BREADCRUMBS)
      expect(crumbs(2)).toHaveLength(DEFAULT_MAX_BREADCRUMBS)
    })
  })

  describe('pipeline', () => {
    it('scrubs credentials after beforeSend, so the hook cannot re-add one', () => {
      vi.stubGlobal('location', { href: 'https://app.example.com/reset?token=leak-url' })
      const fetchMock = stubFetch()
      const provider = createProvider({
        apiKey: API_KEY,
        beforeSend: (event) => ({
          ...event,
          properties: { ...event.properties, extra: { password: 'leak-hook' } },
        }),
      })
      provider.addBreadcrumb?.({ message: 'Authorization: Bearer leak-crumb' })

      provider.captureException(new Error('Bearer leak-message'), {
        extra: { secret: 'leak-extra' },
      })

      const text = JSON.stringify(sentBody(fetchMock))
      expect(text).not.toMatch(/leak-url|leak-hook|leak-crumb|leak-message|leak-extra/)
      expect(sentBody(fetchMock).api_key).toBe(API_KEY)
    })

    it('drops the event when beforeSend returns null', () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ apiKey: API_KEY, beforeSend: () => null })
      expect(provider.captureException(new Error('x'))).toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('drops the event and warns once when beforeSend throws', () => {
      const fetchMock = stubFetch()
      const provider = createProvider({
        apiKey: API_KEY,
        beforeSend: () => {
          throw new Error('hook bug')
        },
      })
      expect(provider.captureException(new Error('a'))).toBeUndefined()
      expect(provider.captureMessage('b')).toBeUndefined()

      expect(fetchMock).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('beforeSend threw (hook bug)')
    })

    it('sends two identical events in a row once', () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ apiKey: API_KEY })
      const error = new Error('loop')

      expect(provider.captureException(error)).toMatch(UUID)
      expect(provider.captureException(error)).toBeUndefined()
      provider.captureException(new Error('different'))
      provider.captureException(error)

      expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('samples events with sampleRate', () => {
      const fetchMock = stubFetch()
      const random = vi.spyOn(Math, 'random')
      const provider = createProvider({ apiKey: API_KEY, sampleRate: 0.5 })

      random.mockReturnValueOnce(0.7)
      expect(provider.captureMessage('dropped')).toBeUndefined()
      random.mockReturnValueOnce(0.2)
      expect(provider.captureMessage('kept')).toMatch(UUID)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(sentBody(fetchMock).properties.$exception_list).toEqual([
        expect.objectContaining({ value: 'kept' }),
      ])
    })

    it('stops sending while rate limited', async () => {
      const fetchMock = stubFetch(429, { 'Retry-After': '60' })
      const provider = createProvider({ apiKey: API_KEY })
      provider.captureMessage('first')
      await provider.flush?.()

      expect(provider.captureMessage('second')).toBeUndefined()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('returns undefined when no transport can send', () => {
      vi.stubGlobal('fetch', undefined)
      vi.stubGlobal('navigator', undefined)
      expect(createProvider({ apiKey: API_KEY }).captureMessage('m')).toBeUndefined()
    })
  })

  it('reports an ErrorEvent passed to captureException by the error it carries', () => {
    const fetchMock = stubFetch()
    const error = new RangeError('inside event')
    createProvider({ apiKey: API_KEY }).captureException(
      Object.assign(new Event('error'), { error }),
    )
    expect(sentBody(fetchMock).properties.$exception_list[0]).toMatchObject({
      type: 'RangeError',
      value: 'inside event',
    })
  })

  it('never throws on hostile input and warns once', () => {
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })
    const hostileContext = {
      get tags(): never {
        throw new Error('getter boom')
      },
    }
    expect(provider.captureException(new Error('x'), hostileContext)).toBeUndefined()
    expect(provider.captureMessage('y', 'error', hostileContext)).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('getter boom')
  })
})
