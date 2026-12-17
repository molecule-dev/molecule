/**
 * Tests for the Plausible analytics provider.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AnalyticsProvider } from '@molecule/api-analytics'
import { setProvider, track, trackBondFailure } from '@molecule/api-analytics'
import { unbond } from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'

import { createProvider, provider } from '../provider.js'
import { analyticsPlausibleSecretDefinitions } from '../secrets.js'
import { PlausibleApiError } from '../transport.js'
import { runWithPlausibleVisitor } from '../visitor.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const VISITOR = { userAgent: CHROME, ip: '203.0.113.7' }

/**
 * Builds Plausible's answer for an accepted event.
 * @param dropped - Whether Plausible marks the event as discarded.
 * @returns The 202 response.
 */
const accepted = (dropped = false): Response =>
  new Response('ok', { status: 202, headers: dropped ? { 'x-plausible-dropped': '1' } : {} })

/**
 * Reads one request the provider made.
 * @param index - Which fetch call (0 = the first).
 * @returns The URL, init, headers and parsed JSON body of that call.
 */
const request = (
  index = 0,
): { url: string; init: RequestInit; headers: Headers; body: Record<string, unknown> } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return {
    url: String(input),
    init: init ?? {},
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  }
}

describe('Plausible analytics provider', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    vi.stubEnv('PLAUSIBLE_DOMAIN', 'example.com')
    vi.stubEnv('PLAUSIBLE_BASE_URL', '')
    mockFetch.mockImplementation(async () => accepted())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    unbond('analytics')
  })

  describe('track', () => {
    it('sends the event name and properties, and nothing that identifies the user', async () => {
      await createProvider().track({
        name: 'Signup',
        userId: 'user-123',
        anonymousId: 'anon-456',
        timestamp: new Date('2020-01-01T00:00:00.000Z'),
        properties: { plan: 'pro', seats: 3 },
      })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, body } = request()
      expect(url).toBe('https://plausible.io/api/event')
      expect(init.method).toBe('POST')
      expect(body).toEqual({
        name: 'Signup',
        url: 'https://example.com/',
        domain: 'example.com',
        props: { plan: 'pro', seats: 3 },
      })
      expect(String(init.body)).not.toContain('user-123')
      expect(String(init.body)).not.toContain('anon-456')
      expect(String(init.body)).not.toContain('2020-01-01')
    })

    it('sends only name, url and domain for an event without properties', async () => {
      await createProvider().track({ name: 'Signup' })

      expect(request().body).toEqual({
        name: 'Signup',
        url: 'https://example.com/',
        domain: 'example.com',
      })
    })

    it("carries the visitor's User-Agent, IP address and page from runWithPlausibleVisitor", async () => {
      await runWithPlausibleVisitor({ ...VISITOR, url: 'https://example.com/welcome' }, () =>
        createProvider().track({ name: 'Signup' }),
      )

      const { headers, body } = request()
      expect(headers.get('user-agent')).toBe(CHROME)
      expect(headers.get('x-forwarded-for')).toBe('203.0.113.7')
      expect(body.url).toBe('https://example.com/welcome')
    })

    it('sends a revenue amount beside a currency code as revenue, not as properties', async () => {
      await createProvider().track({
        name: 'Purchase',
        properties: { revenue: 49.99, currency: 'usd', plan: 'pro' },
      })

      expect(request().body).toEqual({
        name: 'Purchase',
        url: 'https://example.com/',
        domain: 'example.com',
        props: { plan: 'pro' },
        revenue: { currency: 'USD', amount: 49.99 },
      })
    })

    it('accepts a decimal string as the revenue amount', async () => {
      await createProvider().track({
        name: 'Purchase',
        properties: { revenue: ' 1322.22 ', currency: ' EUR ' },
      })

      const { body } = request()
      expect(body.revenue).toEqual({ currency: 'EUR', amount: '1322.22' })
      expect(body).not.toHaveProperty('props')
    })

    it('accepts revenue as an { amount, currency } object and keeps other properties', async () => {
      await createProvider().track({
        name: 'Purchase',
        properties: {
          revenue: { amount: '49.00', currency: 'eur' },
          currency: 'shown as a property',
        },
      })

      const { body } = request()
      expect(body.revenue).toEqual({ currency: 'EUR', amount: '49.00' })
      expect(body.props).toEqual({ currency: 'shown as a property' })
    })

    it('leaves revenue it cannot read as ordinary properties', async () => {
      const plausible = createProvider()

      await plausible.track({ name: 'A', properties: { revenue: 49.99 } })
      await plausible.track({ name: 'B', properties: { revenue: 'lots', currency: 'USD' } })
      await plausible.track({ name: 'C', properties: { revenue: 5, currency: 'dollars' } })
      await plausible.track({ name: 'D', properties: { revenue: { amount: 5 } } })
      await plausible.track({ name: 'E', properties: { revenue: Number.NaN, currency: 'USD' } })
      await plausible.track({ name: 'F', properties: { revenue: [5], currency: 'USD' } })

      expect(request(0).body).toMatchObject({ props: { revenue: 49.99 } })
      expect(request(1).body).toMatchObject({ props: { revenue: 'lots', currency: 'USD' } })
      expect(request(2).body).toMatchObject({ props: { revenue: 5, currency: 'dollars' } })
      expect(request(3).body).toMatchObject({ props: { revenue: '{"amount":5}' } })
      expect(request(4).body).toMatchObject({ props: { currency: 'USD' } })
      expect(request(5).body).toMatchObject({ props: { revenue: '[5]', currency: 'USD' } })
      for (let i = 0; i < 6; i++) expect(request(i).body).not.toHaveProperty('revenue')
    })
  })

  describe('page', () => {
    it('sends a pageview with the URL, referrer and page details', async () => {
      await createProvider().page({
        url: 'https://example.com/pricing?utm_source=newsletter',
        path: '/ignored-when-url-is-set',
        referrer: 'https://news.example.org/post',
        name: 'Pricing',
        category: 'Marketing',
        userId: 'user-123',
        anonymousId: 'anon-456',
        properties: { variant: 'b' },
      })

      const { init, body } = request()
      expect(body).toEqual({
        name: 'pageview',
        url: 'https://example.com/pricing?utm_source=newsletter',
        domain: 'example.com',
        referrer: 'https://news.example.org/post',
        props: { page_name: 'Pricing', page_category: 'Marketing', variant: 'b' },
      })
      expect(String(init.body)).not.toContain('user-123')
      expect(String(init.body)).not.toContain('anon-456')
    })

    it('builds the URL from the path when no URL is given', async () => {
      const plausible = createProvider()

      await plausible.page({ path: '/pricing' })
      await plausible.page({ url: '', path: '/docs' })

      expect(request(0).body).toEqual({
        name: 'pageview',
        url: 'https://example.com/pricing',
        domain: 'example.com',
      })
      expect(request(1).body.url).toBe('https://example.com/docs')
    })

    it("falls back to the visitor's page, then to the site root", async () => {
      const plausible = createProvider()

      await runWithPlausibleVisitor({ url: 'https://example.com/blog/post' }, () =>
        plausible.page({}),
      )
      await plausible.page({})

      expect(request(0).body.url).toBe('https://example.com/blog/post')
      expect(request(1).body.url).toBe('https://example.com/')
    })

    it("lets the page view's own properties win over page_name and page_category", async () => {
      await createProvider().page({
        path: '/pricing',
        name: 'Pricing',
        category: 'Marketing',
        properties: { page_name: 'Plans' },
      })

      expect(request().body.props).toEqual({ page_name: 'Plans', page_category: 'Marketing' })
    })
  })

  describe('identify, group and reset', () => {
    it('send nothing, even when Plausible is not configured', async () => {
      vi.stubEnv('PLAUSIBLE_DOMAIN', '')
      const plausible = createProvider()

      await expect(
        plausible.identify({ userId: 'user-123', email: 'a@example.com', name: 'Ada' }),
      ).resolves.toBeUndefined()
      await expect(plausible.group('org-1', { plan: 'team' })).resolves.toBeUndefined()
      await expect(plausible.reset()).resolves.toBeUndefined()
      await expect(plausible.flush()).resolves.toBeUndefined()

      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
      expect(plausible.stats()).toEqual({ sent: 0, dropped: 0, failed: 0 })
    })
  })

  describe('configuration', () => {
    it('uses the options over the environment', async () => {
      vi.stubEnv('PLAUSIBLE_BASE_URL', 'https://env.example.com')
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      const plausible = createProvider({
        domain: 'shop.example.org',
        baseUrl: 'https://stats.example.org/',
        siteUrl: 'https://www.example.org',
        timeoutMs: 3_000,
      })

      await plausible.page({ path: '/cart' })

      const { url, body } = request()
      expect(url).toBe('https://stats.example.org/api/event')
      expect(body).toEqual({
        name: 'pageview',
        url: 'https://www.example.org/cart',
        domain: 'shop.example.org',
      })
      expect(timeout).toHaveBeenCalledWith(3_000)
      timeout.mockRestore()
    })

    it('follows environment variables set after the provider was created', async () => {
      vi.stubEnv('PLAUSIBLE_DOMAIN', '')
      const plausible = createProvider()
      vi.stubEnv('PLAUSIBLE_DOMAIN', 'late.example.com')
      vi.stubEnv('PLAUSIBLE_BASE_URL', 'https://stats.late.example.com')

      await plausible.track({ name: 'Signup' })

      expect(request().url).toBe('https://stats.late.example.com/api/event')
      expect(request().body.domain).toBe('late.example.com')
    })
  })

  describe('failures', () => {
    it('rejects track() and page() with a config-missing error when PLAUSIBLE_DOMAIN is not set', async () => {
      vi.stubEnv('PLAUSIBLE_DOMAIN', '')
      const plausible = createProvider()

      await expect(plausible.track({ name: 'Signup' })).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
        message: expect.stringContaining('PLAUSIBLE_DOMAIN is not set') as string,
      })
      await expect(plausible.page({ path: '/' })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })

      expect(mockFetch).not.toHaveBeenCalled()
      expect(plausible.stats()).toEqual({ sent: 0, dropped: 0, failed: 2 })
    })

    it('rejects with PlausibleApiError on an HTTP error and reports it', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ errors: { event_name: ["can't be blank"] } }), {
          status: 400,
        }),
      )
      const plausible = createProvider()

      const error = await plausible.track({ name: '' }).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(PlausibleApiError)
      expect(error).toMatchObject({ status: 400, code: 'event_name' })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'analytics-plausible',
        operation: 'send',
        error: { name: 'PlausibleHttp400' },
      })
      expect(plausible.stats()).toEqual({ sent: 0, dropped: 0, failed: 1 })
    })

    it('rejects with the fetch error on a network failure and reports it', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(failure)
      const plausible = createProvider()

      await expect(plausible.page({ path: '/pricing' })).rejects.toBe(failure)

      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'analytics-plausible',
        operation: 'send',
        error: { name: 'PlausibleError' },
      })
      expect(plausible.stats()).toEqual({ sent: 0, dropped: 0, failed: 1 })
    })
  })

  describe('discarded events', () => {
    it('counts recorded, discarded and failed events separately', async () => {
      const warn = vi.fn()
      const plausible = createProvider({ warn })
      mockFetch.mockResolvedValueOnce(accepted())
      mockFetch.mockResolvedValueOnce(accepted(true))
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      await plausible.track({ name: 'A' })
      await plausible.track({ name: 'B' })
      await plausible.track({ name: 'C' }).catch((_error: unknown) => undefined)

      expect(plausible.stats()).toEqual({ sent: 1, dropped: 1, failed: 1 })
    })

    it('returns a copy of the counters', async () => {
      const plausible = createProvider()
      const before = plausible.stats()

      await plausible.track({ name: 'Signup' })

      expect(before).toEqual({ sent: 0, dropped: 0, failed: 0 })
      expect(plausible.stats()).toEqual({ sent: 1, dropped: 0, failed: 0 })
    })

    it("warns when Plausible discards an event sent without a visitor's IP address", async () => {
      const warn = vi.fn()
      const plausible = createProvider({ warn })
      mockFetch.mockResolvedValueOnce(accepted(true))

      await expect(plausible.track({ name: 'Signup' })).resolves.toBeUndefined()

      expect(warn).toHaveBeenCalledTimes(1)
      const [message, detail] = warn.mock.calls[0] ?? []
      expect(message).toContain(
        "Plausible analytics: Plausible discarded an event that was sent without a visitor's IP address",
      )
      expect(message).toContain('runWithPlausibleVisitor({ userAgent, ip }, handler)')
      expect(detail).toEqual({ event: 'Signup', domain: 'example.com' })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('repeats a warning of the same kind at most once a minute', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'))
      const warn = vi.fn()
      const plausible = createProvider({ warn })
      mockFetch.mockImplementation(async () => accepted(true))

      await plausible.track({ name: 'A' })
      vi.setSystemTime(new Date('2026-12-17T10:00:59.000Z'))
      await plausible.track({ name: 'B' })
      expect(warn).toHaveBeenCalledTimes(1)

      vi.setSystemTime(new Date('2026-12-17T10:01:00.000Z'))
      await plausible.track({ name: 'C' })
      expect(warn).toHaveBeenCalledTimes(2)
      expect(plausible.stats().dropped).toBe(3)
    })

    it('warns about the domain when Plausible has recorded none of the events sent with a visitor', async () => {
      const warn = vi.fn()
      const plausible = createProvider({ warn })
      mockFetch.mockImplementation(async () => accepted(true))

      await runWithPlausibleVisitor(VISITOR, async () => {
        await plausible.track({ name: 'A' })
        await plausible.page({ path: '/pricing' })
      })

      expect(warn).toHaveBeenCalledTimes(1)
      const [message, detail] = warn.mock.calls[0] ?? []
      expect(message).toContain('Plausible has discarded all 1 event(s) sent so far')
      expect(message).toContain('PLAUSIBLE_DOMAIN')
      expect(detail).toEqual({ event: 'A', domain: 'example.com', dropped: 1 })
    })

    it('stays quiet about a discarded visitor event once Plausible has recorded one', async () => {
      const warn = vi.fn()
      const plausible = createProvider({ warn })
      mockFetch.mockResolvedValueOnce(accepted())
      mockFetch.mockResolvedValueOnce(accepted(true))

      await runWithPlausibleVisitor(VISITOR, async () => {
        await plausible.track({ name: 'A' })
        await plausible.track({ name: 'B' })
      })

      expect(warn).not.toHaveBeenCalled()
      expect(plausible.stats()).toEqual({ sent: 1, dropped: 1, failed: 0 })
    })

    it('does not warn when the event is recorded', async () => {
      const warn = vi.fn()

      await createProvider({ warn }).track({ name: 'Signup' })

      expect(warn).not.toHaveBeenCalled()
    })

    it('warns through console.warn by default', async () => {
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      mockFetch.mockResolvedValueOnce(accepted(true))

      await createProvider().track({ name: 'Signup' })

      expect(consoleWarn).toHaveBeenCalledTimes(1)
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining('Plausible analytics: Plausible discarded an event'),
        { event: 'Signup', domain: 'example.com' },
      )
      consoleWarn.mockRestore()
    })

    it('still resolves when the warn sink throws', async () => {
      const warn = vi.fn(() => {
        throw new Error('logger is down')
      })
      mockFetch.mockResolvedValueOnce(accepted(true))
      const plausible = createProvider({ warn })

      await expect(plausible.track({ name: 'Signup' })).resolves.toBeUndefined()

      expect(warn).toHaveBeenCalledTimes(1)
      expect(plausible.stats().dropped).toBe(1)
    })
  })

  describe('flush', () => {
    it('waits for the events still being sent', async () => {
      const answers: Array<(response: Response) => void> = []
      mockFetch.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            answers.push(resolve)
          }),
      )
      const plausible = createProvider()
      const first = plausible.track({ name: 'A' })
      const second = plausible.page({ path: '/pricing' })

      let flushed = false
      const flushing = plausible.flush().then(() => {
        flushed = true
      })
      await Promise.resolve()
      expect(flushed).toBe(false)

      answers[0]?.(accepted())
      await first
      expect(flushed).toBe(false)

      answers[1]?.(accepted())
      await second
      await flushing
      expect(flushed).toBe(true)
      expect(plausible.stats().sent).toBe(2)
    })

    it('resolves when an event being sent fails, and when nothing is being sent', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
      const plausible = createProvider()
      const failing = plausible.track({ name: 'A' }).catch((caught: unknown) => caught)

      await expect(plausible.flush()).resolves.toBeUndefined()
      await expect(failing).resolves.toBeInstanceOf(TypeError)
      await expect(plausible.flush()).resolves.toBeUndefined()
    })
  })

  describe('default provider', () => {
    it('implements the whole analytics interface', () => {
      const typed: AnalyticsProvider = provider

      expect(typed).toBe(provider)
      expect(Object.keys(provider).sort()).toEqual([
        'flush',
        'group',
        'identify',
        'page',
        'reset',
        'stats',
        'track',
      ])
      for (const method of Object.values(provider)) expect(method).toBeTypeOf('function')
    })

    it('is configured from the environment at call time', async () => {
      vi.stubEnv('PLAUSIBLE_DOMAIN', 'default.example.com')
      vi.stubEnv('PLAUSIBLE_BASE_URL', 'https://stats.example.com')

      await provider.track({ name: 'Signup' })

      expect(request().url).toBe('https://stats.example.com/api/event')
      expect(request().body.domain).toBe('default.example.com')
    })

    it('sends events tracked through @molecule/api-analytics once bonded', async () => {
      setProvider(provider)

      await runWithPlausibleVisitor(VISITOR, () =>
        track({ name: 'Signup', properties: { plan: 'pro' } }),
      )

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(request().body).toEqual({
        name: 'Signup',
        url: 'https://example.com/',
        domain: 'example.com',
        props: { plan: 'pro' },
      })
      expect(request().headers.get('x-forwarded-for')).toBe('203.0.113.7')
    })

    it('reports its own failure once when it is the bonded provider, without looping', async () => {
      const actual = await vi.importActual<{
        trackBondFailure: typeof trackBondFailure
        resetBondFailureThrottleForTests: () => void
      }>('@molecule/api-analytics')
      actual.resetBondFailureThrottleForTests()
      vi.mocked(trackBondFailure).mockImplementation(actual.trackBondFailure)
      mockFetch.mockImplementation(async () => {
        throw new TypeError('fetch failed')
      })
      setProvider(provider)

      await expect(track({ name: 'Signup' })).rejects.toThrow('fetch failed')

      // The real trackBondFailure tracks `bond.failure` through this same
      // provider; that delivery fails too and must not be reported again.
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2))
      await provider.flush()
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(request(0).body.name).toBe('Signup')
      expect(request(1).body).toMatchObject({
        name: 'bond.failure',
        props: { bond: 'analytics-plausible', operation: 'send', errorName: 'PlausibleError' },
      })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      actual.resetBondFailureThrottleForTests()
    })
  })

  describe('secrets', () => {
    it('registers PLAUSIBLE_DOMAIN as required and PLAUSIBLE_BASE_URL as optional', () => {
      expect(analyticsPlausibleSecretDefinitions).toEqual([
        {
          key: 'PLAUSIBLE_DOMAIN',
          description: expect.stringMatching(/^Plausible site domain — /) as string,
          helpUrl: 'https://plausible.io/sites',
          required: true,
          example: 'example.com',
        },
        {
          key: 'PLAUSIBLE_BASE_URL',
          description: expect.stringMatching(/^Plausible base URL — Optional\. /) as string,
          helpUrl: 'https://plausible.io/docs/events-api',
          required: false,
          example: 'https://plausible.io',
          default: 'https://plausible.io',
        },
      ])
      expect(getSecretDefinition('PLAUSIBLE_DOMAIN')).toEqual(
        analyticsPlausibleSecretDefinitions[0],
      )
      expect(getSecretDefinition('PLAUSIBLE_BASE_URL')).toEqual(
        analyticsPlausibleSecretDefinitions[1],
      )
    })
  })

  describe('index exports', () => {
    it('exports only the runtime values the bond documents', async () => {
      const exports = await import('../index.js')

      expect(Object.keys(exports).sort()).toEqual([
        'PLAUSIBLE_DEFAULT_BASE_URL',
        'PlausibleApiError',
        'analyticsPlausibleSecretDefinitions',
        'createProvider',
        'getPlausibleVisitor',
        'provider',
        'runWithPlausibleVisitor',
        'sendPlausibleEvent',
      ])
      expect(exports.provider).toBe(provider)
      expect(exports.PLAUSIBLE_DEFAULT_BASE_URL).toBe('https://plausible.io')
    })
  })
})
