import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  type MockInstance,
  vi,
} from 'vitest'

import * as entry from '../index.js'
import { createProvider, provider } from '../provider.js'
import { PlausibleApiError } from '../transport.js'
import type { PlausibleOptions } from '../types.js'
import { sentPayload, sentUrl, stubBrowser, stubFetch } from './helpers.js'

const options: PlausibleOptions = { domain: 'example.com' }

/** Narrows an optional provider method the Plausible provider always implements. */
const required = <T>(method: T | undefined): T => {
  if (method === undefined) throw new Error('provider method is missing')
  return method
}

let fetchMock: Mock<typeof fetch>
let warn: MockInstance<typeof console.warn>

beforeEach(() => {
  vi.resetAllMocks()
  fetchMock = stubFetch()
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  stubBrowser({
    href: 'https://app.example.com/dashboard?tab=2',
    referrer: 'https://www.google.com/',
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createProvider without a domain', () => {
  it.each([
    ['no options', undefined],
    ['an empty domain', { domain: '' }],
    ['a blank domain', { domain: ' , ' }],
  ])('warns once and sends nothing for %s', async (_label, given) => {
    const analytics = createProvider(given)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('VITE_PLAUSIBLE_DOMAIN')
    await analytics.track({ name: 'Signup' })
    await analytics.page({ path: '/' })
    await analytics.identify({ userId: 'u1' })
    await required(analytics.group)('org')
    await required(analytics.reset)()
    await required(analytics.flush)()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('track', () => {
  it('sends the event with the scrubbed page URL, referrer and properties', async () => {
    stubBrowser({
      href: 'https://app.example.com/dashboard?tab=2&token=abc123#section',
      referrer: 'https://news.example.org/post?session=xyz',
    })
    await createProvider(options).track({
      name: 'Signup',
      properties: { plan: 'pro', password: 'hunter2' },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('https://plausible.io/api/event', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: expect.any(String),
      keepalive: true,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    expect(sentPayload(fetchMock)).toEqual({
      n: 'Signup',
      u: 'https://app.example.com/dashboard?tab=2&token=[REDACTED]',
      d: 'example.com',
      r: 'https://news.example.org/post?session=[REDACTED]',
      p: { plan: 'pro', password: '[REDACTED]' },
    })
  })

  it('sends a null referrer and no p when there are none', async () => {
    stubBrowser({ href: 'https://app.example.com/', referrer: '' })
    await createProvider(options).track({ name: 'Opened' })
    expect(sentPayload(fetchMock)).toEqual({
      n: 'Opened',
      u: 'https://app.example.com/',
      d: 'example.com',
      r: null,
    })
  })

  it('cleans the configured domain before sending', async () => {
    await createProvider({ domain: ' https://Example.com/ , https://Docs.example.com/ ' }).track({
      name: 'Signup',
    })
    expect(sentPayload(fetchMock).d).toBe('example.com,docs.example.com')
  })

  it('leaves out the identity fields of the core interface', async () => {
    await createProvider(options).track({
      name: 'auth.login',
      properties: { userId: 'u_1', email: 'alice@example.com', method: 'password-less' },
      userId: 'u_1',
      anonymousId: 'anon_1',
    })
    const payload = sentPayload(fetchMock)
    expect(payload.p).toEqual({ method: 'password-less' })
    expect(JSON.stringify(payload)).not.toContain('u_1')
    expect(JSON.stringify(payload)).not.toContain('anon_1')
    expect(JSON.stringify(payload)).not.toContain('alice@example.com')
  })

  it('keeps the fragment and sets h: 1 in hashMode', async () => {
    stubBrowser({ href: 'https://app.example.com/#/settings?tab=billing' })
    await createProvider({ ...options, hashMode: true }).track({ name: 'Saved' })
    expect(sentPayload(fetchMock)).toMatchObject({
      u: 'https://app.example.com/#/settings?tab=billing',
      h: 1,
    })
  })

  describe('revenue', () => {
    it('sends revenue given as { currency, amount } and removes it from the properties', async () => {
      await createProvider(options).track({
        name: 'Purchase',
        properties: { revenue: { currency: 'usd', amount: 49.99 }, plan: 'pro' },
      })
      const payload = sentPayload(fetchMock)
      expect(payload.$).toEqual({ currency: 'USD', amount: 49.99 })
      expect(payload.p).toEqual({ plan: 'pro' })
    })

    it('sends a numeric revenue beside a currency code', async () => {
      await createProvider(options).track({
        name: 'Purchase',
        properties: { revenue: '1322.22', currency: 'EUR' },
      })
      const payload = sentPayload(fetchMock)
      expect(payload.$).toEqual({ currency: 'EUR', amount: '1322.22' })
      expect(payload.p).toEqual({ currency: 'EUR' })
    })

    it('keeps invalid revenue as an ordinary property', async () => {
      await createProvider(options).track({
        name: 'Purchase',
        properties: { revenue: 49.99 },
      })
      await createProvider(options).track({
        name: 'Purchase',
        properties: { revenue: { currency: 'dollars', amount: 5 } },
      })
      expect(sentPayload(fetchMock, 0)).not.toHaveProperty('$')
      expect(sentPayload(fetchMock, 0).p).toEqual({ revenue: 49.99 })
      expect(sentPayload(fetchMock, 1)).not.toHaveProperty('$')
      expect(sentPayload(fetchMock, 1).p).toEqual({
        revenue: '{"currency":"dollars","amount":5}',
      })
    })

    it('does not change the caller properties', async () => {
      const properties = { revenue: { currency: 'USD', amount: 10 }, plan: 'pro' }
      await createProvider(options).track({ name: 'Purchase', properties })
      expect(properties).toEqual({ revenue: { currency: 'USD', amount: 10 }, plan: 'pro' })
    })
  })
})

describe('page', () => {
  it('sends a pageview for the URL core auto-tracking passes (a path with query and hash)', async () => {
    await createProvider(options).page({
      path: '/settings',
      url: '/settings?tab=2&code=abc#profile',
    })
    expect(sentPayload(fetchMock)).toEqual({
      n: 'pageview',
      u: 'https://app.example.com/settings?tab=2&code=[REDACTED]',
      d: 'example.com',
      r: 'https://www.google.com/',
    })
  })

  it('resolves a path when no URL is given, and uses the current page when neither is', async () => {
    const analytics = createProvider(options)
    await analytics.page({ path: '/pricing' })
    await analytics.page({})
    expect(sentPayload(fetchMock, 0).u).toBe('https://app.example.com/pricing')
    expect(sentPayload(fetchMock, 1).u).toBe('https://app.example.com/dashboard?tab=2')
  })

  it('uses an absolute URL as given, minus credentials', async () => {
    await createProvider(options).page({
      url: 'https://' + 'u:p' + '@shop.example.com/cart?key=k1',
    })
    expect(sentPayload(fetchMock).u).toBe('https://shop.example.com/cart?key=[REDACTED]')
  })

  it('uses the referrer given by the caller over document.referrer', async () => {
    await createProvider(options).page({ path: '/', referrer: 'https://ref.example.com/' })
    expect(sentPayload(fetchMock).r).toBe('https://ref.example.com/')
  })

  it('sends the page name, category and properties as custom properties', async () => {
    await createProvider(options).page({
      path: '/docs',
      name: 'Docs',
      category: 'Marketing',
      properties: { section: 'intro', page_category: 'Override' },
    })
    expect(sentPayload(fetchMock).p).toEqual({
      page_name: 'Docs',
      page_category: 'Override',
      section: 'intro',
    })
  })

  it('does not read revenue from a pageview', async () => {
    await createProvider(options).page({
      path: '/',
      properties: { revenue: { currency: 'USD', amount: 1 } },
    })
    expect(sentPayload(fetchMock)).not.toHaveProperty('$')
  })

  it('keeps the hash route in hashMode', async () => {
    await createProvider({ ...options, hashMode: true }).page({
      path: '/',
      url: '/#/orders/42',
    })
    expect(sentPayload(fetchMock)).toMatchObject({
      u: 'https://app.example.com/#/orders/42',
      h: 1,
    })
  })
})

describe('apiHost', () => {
  it.each([
    ['https://stats.example.com', 'https://stats.example.com/api/event'],
    ['https://stats.example.com/', 'https://stats.example.com/api/event'],
    ['stats.example.com', 'https://stats.example.com/api/event'],
    ['/stats', '/stats/api/event'],
    ['https://stats.example.com/api/event', 'https://stats.example.com/api/event'],
  ])('sends to %s as %s', async (apiHost, expected) => {
    await createProvider({ ...options, apiHost }).track({ name: 'Signup' })
    expect(sentUrl(fetchMock)).toBe(expected)
  })
})

describe('privacy', () => {
  it('sends nothing for a Do-Not-Track visitor', async () => {
    stubBrowser({ navigator: { doNotTrack: '1' } })
    const analytics = createProvider(options)
    await analytics.track({ name: 'Signup' })
    await analytics.page({ path: '/' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('counts Do-Not-Track visitors with respectDoNotTrack: false', async () => {
    stubBrowser({ navigator: { doNotTrack: '1' } })
    await createProvider({ ...options, respectDoNotTrack: false }).track({ name: 'Signup' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['returns true', () => true],
    ['resolves true', async () => true],
  ])('sends nothing when optOut %s', async (_label, optOut) => {
    const analytics = createProvider({ ...options, optOut })
    await analytics.track({ name: 'Signup' })
    await analytics.page({ path: '/' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks optOut before every event', async () => {
    let optedOut = false
    const optOut = vi.fn(() => optedOut)
    const analytics = createProvider({ ...options, optOut })
    await analytics.track({ name: 'First' })
    optedOut = true
    await analytics.track({ name: 'Second' })
    optedOut = false
    await analytics.page({ path: '/' })
    expect(optOut).toHaveBeenCalledTimes(3)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sentPayload(fetchMock, 0).n).toBe('First')
    expect(sentPayload(fetchMock, 1).n).toBe('pageview')
  })

  it('sends nothing and reports when optOut throws', async () => {
    const failure = new Error('consent manager not ready')
    const onError = vi.fn()
    await createProvider({
      ...options,
      onError,
      optOut: () => {
        throw failure
      },
    }).track({ name: 'Signup' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(failure, undefined)
  })

  it('sends nothing and reports when an async optOut rejects', async () => {
    const onError = vi.fn()
    await createProvider({
      ...options,
      onError,
      optOut: () => Promise.reject(new Error('storage blocked')),
    }).track({ name: 'Signup' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(new Error('storage blocked'), undefined)
  })

  it('does not ask optOut when the page already skips the event', async () => {
    stubBrowser({ navigator: { doNotTrack: '1' } })
    const optOut = vi.fn(() => false)
    await createProvider({ ...options, optOut }).track({ name: 'Signup' })
    expect(optOut).not.toHaveBeenCalled()
  })

  it('skips localhost and logs one warning naming trackLocalhost', async () => {
    stubBrowser({ href: 'http://localhost:5173/' })
    const analytics = createProvider(options)
    await analytics.track({ name: 'One' })
    await analytics.page({ path: '/' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('(localhost)')
    expect(String(warn.mock.calls[0]?.[0])).toContain('trackLocalhost: true')
  })

  it('skips an automated browser with the same single warning', async () => {
    stubBrowser({ navigator: { webdriver: true } })
    const analytics = createProvider(options)
    await analytics.track({ name: 'One' })
    await analytics.track({ name: 'Two' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('(automation)')
  })

  it('sends from localhost with trackLocalhost', async () => {
    stubBrowser({ href: 'http://localhost:5173/app' })
    await createProvider({ ...options, trackLocalhost: true }).track({ name: 'Dev' })
    expect(sentPayload(fetchMock).u).toBe('http://localhost:5173/app')
    expect(warn).not.toHaveBeenCalled()
  })

  it('sends nothing and logs nothing outside a browser page', async () => {
    vi.unstubAllGlobals()
    fetchMock = stubFetch()
    const optOut = vi.fn(() => false)
    const analytics = createProvider({ ...options, optOut })
    await analytics.track({ name: 'Server' })
    await analytics.page({ path: '/' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(optOut).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('delivery failures', () => {
  it('swallows a network failure and hands it to onError with the payload', async () => {
    const failure = new TypeError('Failed to fetch')
    fetchMock.mockRejectedValueOnce(failure)
    const onError = vi.fn()
    await expect(
      createProvider({ ...options, onError }).track({ name: 'Signup' }),
    ).resolves.toBeUndefined()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(failure, expect.objectContaining({ n: 'Signup' }))
    expect(warn).not.toHaveBeenCalled()
  })

  it('swallows a refused request as a PlausibleApiError', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('{"errors":{"url":["is required"]}}', { status: 400 }),
    )
    const onError = vi.fn()
    await expect(createProvider({ ...options, onError }).page({})).resolves.toBeUndefined()
    const [error, payload] = onError.mock.calls[0] ?? []
    expect(error).toBeInstanceOf(PlausibleApiError)
    expect(error).toMatchObject({ status: 400 })
    expect(payload).toMatchObject({ n: 'pageview', d: 'example.com' })
  })

  it('logs only the first failure without onError', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const analytics = createProvider(options)
    await expect(analytics.track({ name: 'One' })).resolves.toBeUndefined()
    await expect(analytics.track({ name: 'Two' })).resolves.toBeUndefined()
    await expect(analytics.page({ path: '/' })).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('onError')
    expect(warn.mock.calls[0]?.[1]).toEqual(new TypeError('Failed to fetch'))
  })

  it('ignores an onError handler that throws', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const onError = vi.fn(() => {
      throw new Error('handler broke')
    })
    await expect(
      createProvider({ ...options, onError }).track({ name: 'Signup' }),
    ).resolves.toBeUndefined()
    expect(onError).toHaveBeenCalledTimes(1)
  })
})

describe('beacon transport', () => {
  it('queues events with sendBeacon', async () => {
    const sendBeacon = vi.fn<(url: string, data: string) => boolean>(() => true)
    stubBrowser({ href: 'https://app.example.com/', navigator: { sendBeacon } })
    await createProvider({ ...options, transport: 'beacon' }).track({ name: 'Leave' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(sendBeacon).toHaveBeenCalledTimes(1)
    const [url, body] = sendBeacon.mock.calls[0] ?? []
    expect(url).toBe('https://plausible.io/api/event')
    expect(JSON.parse(String(body))).toMatchObject({ n: 'Leave', d: 'example.com' })
  })
})

describe('flush', () => {
  it('waits for every event already started', async () => {
    let release: ((response: Response) => void) | undefined
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    )
    const analytics = createProvider(options)
    const tracked = analytics.track({ name: 'Slow' })
    let flushed = false
    const flushing = required(analytics.flush)().then(() => {
      flushed = true
    })
    await vi.waitFor(() => expect(release).toBeDefined())
    await Promise.resolve()
    expect(flushed).toBe(false)
    required(release)(new Response('ok', { status: 202 }))
    await flushing
    await tracked
    expect(flushed).toBe(true)
  })

  it('resolves at once when nothing is pending, including after failures', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const analytics = createProvider({ ...options, onError: () => {} })
    await required(analytics.flush)()
    await analytics.track({ name: 'Failed' })
    await expect(required(analytics.flush)()).resolves.toBeUndefined()
  })
})

describe('identity methods', () => {
  it('send nothing to Plausible', async () => {
    const analytics = createProvider(options)
    await analytics.identify({
      userId: 'u1',
      email: 'alice@example.com',
      name: 'Alice',
      traits: { plan: 'pro' },
    })
    await required(analytics.group)('org_1', { seats: 5 })
    await required(analytics.reset)()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('implements the full AnalyticsProvider interface', () => {
    const analytics = createProvider(options)
    for (const method of ['identify', 'track', 'page', 'group', 'reset', 'flush'] as const) {
      expect(typeof analytics[method]).toBe('function')
    }
  })
})

describe('lazy provider export', () => {
  it('has no domain, so it warns once and sends nothing', async () => {
    await provider.track({ name: 'Signup' })
    await provider.page({ path: '/' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('VITE_PLAUSIBLE_DOMAIN')
    expect(typeof provider.flush).toBe('function')
  })
})

describe('package entry point', () => {
  it('exports the provider, the payload builder, the transport and the privacy checks', () => {
    expect(entry.createProvider).toBe(createProvider)
    expect(entry.provider).toBe(provider)
    expect(typeof entry.buildEventPayload).toBe('function')
    expect(typeof entry.normalizeDomain).toBe('function')
    expect(typeof entry.toRevenue).toBe('function')
    expect(typeof entry.sendEvent).toBe('function')
    expect(typeof entry.resolveEventEndpoint).toBe('function')
    expect(entry.PlausibleApiError).toBe(PlausibleApiError)
    expect(typeof entry.getIgnoreReason).toBe('function')
    expect(typeof entry.isDoNotTrackEnabled).toBe('function')
    expect(entry.PLAUSIBLE_DEFAULT_API_HOST).toBe('https://plausible.io')
    expect(entry.PLAUSIBLE_OPT_OUT_KEY).toBe('plausible_ignore')
    expect(entry.PLAUSIBLE_PAGEVIEW_EVENT).toBe('pageview')
  })
})
