/**
 * Tests for the Plausible Events API client.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import { PLAUSIBLE_DEFAULT_BASE_URL, PlausibleApiError, sendPlausibleEvent } from '../transport.js'
import { getPlausibleVisitor, runWithPlausibleVisitor } from '../visitor.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/**
 * Builds Plausible's answer for an accepted event.
 * @param headers - Extra response headers (`x-plausible-dropped`).
 * @returns The 202 response.
 */
const accepted = (headers: Record<string, string> = {}): Response =>
  new Response('ok', { status: 202, headers })

/**
 * Reads one request the client made.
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

describe('sendPlausibleEvent', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    vi.stubEnv('PLAUSIBLE_DOMAIN', 'example.com')
    vi.stubEnv('PLAUSIBLE_BASE_URL', '')
    mockFetch.mockImplementation(async () => accepted())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  describe('request', () => {
    it('POSTs the event as JSON to /api/event on Plausible Cloud', async () => {
      const result = await sendPlausibleEvent({ name: 'Signup' })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers, body } = request()
      expect(url).toBe('https://plausible.io/api/event')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('content-type')).toBe('application/json')
      expect(body).toEqual({ name: 'Signup', url: 'https://example.com/', domain: 'example.com' })
      expect(result).toEqual({ status: 202, dropped: 0, domain: 'example.com', visitorIp: false })
    })

    it('sends no credentials: the Events API takes no API key', async () => {
      await sendPlausibleEvent({ name: 'Signup' })

      const { headers } = request()
      expect(headers.get('authorization')).toBeNull()
      expect([...headers.keys()]).toEqual(['content-type'])
    })

    it('sends referrer, revenue and interactive when the event has them', async () => {
      await sendPlausibleEvent({
        name: 'Purchase',
        url: 'https://example.com/thank-you',
        referrer: ' https://news.example.org/post ',
        revenue: { currency: 'EUR', amount: '49.00' },
        interactive: false,
      })

      expect(request().body).toEqual({
        name: 'Purchase',
        url: 'https://example.com/thank-you',
        domain: 'example.com',
        referrer: 'https://news.example.org/post',
        revenue: { currency: 'EUR', amount: '49.00' },
        interactive: false,
      })
    })

    it('leaves out a blank referrer and an empty props object', async () => {
      await sendPlausibleEvent({ name: 'Signup', referrer: '   ', props: {} })

      expect(Object.keys(request().body).sort()).toEqual(['domain', 'name', 'url'])
    })

    it('exports the default base URL', () => {
      expect(PLAUSIBLE_DEFAULT_BASE_URL).toBe('https://plausible.io')
    })
  })

  describe('visitor headers', () => {
    it('sends the visitor passed in options as User-Agent and X-Forwarded-For', async () => {
      const result = await sendPlausibleEvent(
        { name: 'Signup' },
        { visitor: { userAgent: CHROME, ip: '203.0.113.7' } },
      )

      const { headers } = request()
      expect(headers.get('user-agent')).toBe(CHROME)
      expect(headers.get('x-forwarded-for')).toBe('203.0.113.7')
      expect(result.visitorIp).toBe(true)
    })

    it('uses the visitor of the surrounding runWithPlausibleVisitor call, across awaits', async () => {
      await runWithPlausibleVisitor({ userAgent: CHROME, ip: '2001:db8::7' }, async () => {
        await Promise.resolve()
        await sendPlausibleEvent({ name: 'Signup' })
      })

      const { headers } = request()
      expect(headers.get('user-agent')).toBe(CHROME)
      expect(headers.get('x-forwarded-for')).toBe('2001:db8::7')
    })

    it('prefers the visitor in options over the surrounding one', async () => {
      await runWithPlausibleVisitor({ userAgent: CHROME, ip: '203.0.113.7' }, () =>
        sendPlausibleEvent({ name: 'Signup' }, { visitor: { ip: '198.51.100.9' } }),
      )

      const { headers } = request()
      expect(headers.get('x-forwarded-for')).toBe('198.51.100.9')
      expect(headers.get('user-agent')).toBeNull()
    })

    it('keeps the outer fields a nested runWithPlausibleVisitor call does not set', async () => {
      await runWithPlausibleVisitor({ userAgent: CHROME, ip: '203.0.113.7' }, () =>
        runWithPlausibleVisitor({ url: 'https://example.com/checkout' }, () =>
          sendPlausibleEvent({ name: 'Purchase' }),
        ),
      )

      const { headers, body } = request()
      expect(headers.get('user-agent')).toBe(CHROME)
      expect(headers.get('x-forwarded-for')).toBe('203.0.113.7')
      expect(body.url).toBe('https://example.com/checkout')
    })

    it('has no visitor outside runWithPlausibleVisitor and returns the callback result', () => {
      expect(getPlausibleVisitor()).toBeUndefined()
      const seen = runWithPlausibleVisitor({ ip: '203.0.113.7' }, () => getPlausibleVisitor())
      expect(seen).toEqual({ ip: '203.0.113.7' })
      expect(getPlausibleVisitor()).toBeUndefined()
    })

    it('sets neither header without a visitor', async () => {
      const result = await sendPlausibleEvent({ name: 'Signup' })

      const { headers } = request()
      expect(headers.get('user-agent')).toBeNull()
      expect(headers.get('x-forwarded-for')).toBeNull()
      expect(result.visitorIp).toBe(false)
    })

    it('keeps only real IP addresses from a forwarded list and unwraps IPv4-mapped ones', async () => {
      await sendPlausibleEvent(
        { name: 'Signup' },
        { visitor: { ip: ' ::ffff:203.0.113.7 , unknown, 10.0.0.2,\r\nX-Evil: 1' } },
      )

      expect(request().headers.get('x-forwarded-for')).toBe('203.0.113.7, 10.0.0.2')
    })

    it('omits X-Forwarded-For when the IP is not an address', async () => {
      const result = await sendPlausibleEvent(
        { name: 'Signup' },
        { visitor: { ip: 'not-an-ip\r\nX-Evil: 1' } },
      )

      expect(request().headers.get('x-forwarded-for')).toBeNull()
      expect(result.visitorIp).toBe(false)
    })

    it('strips characters that are not valid in a header from the User-Agent', async () => {
      await sendPlausibleEvent(
        { name: 'Signup' },
        { visitor: { userAgent: ` Mozilla/5.0\r\nX-Evil: 1 ${String.fromCodePoint(0x1f600)} ` } },
      )

      expect(request().headers.get('user-agent')).toBe('Mozilla/5.0X-Evil: 1')
    })

    it('omits the User-Agent when nothing usable remains', async () => {
      await sendPlausibleEvent({ name: 'Signup' }, { visitor: { userAgent: ' \t\r\n ' } })

      expect(request().headers.get('user-agent')).toBeNull()
    })
  })

  describe('event URL', () => {
    it('keeps an absolute URL as it is, whatever its scheme', async () => {
      await sendPlausibleEvent({ name: 'pageview', url: 'app://localhost/login' })
      await sendPlausibleEvent({
        name: 'pageview',
        url: 'https://shop.example.com/cart?utm_source=x',
      })

      expect(request(0).body.url).toBe('app://localhost/login')
      expect(request(1).body.url).toBe('https://shop.example.com/cart?utm_source=x')
    })

    it('resolves a path against the site', async () => {
      await sendPlausibleEvent({ name: 'pageview', url: '/pricing' })
      await sendPlausibleEvent({ name: 'pageview', url: 'docs/start' })

      expect(request(0).body.url).toBe('https://example.com/pricing')
      expect(request(1).body.url).toBe('https://example.com/docs/start')
    })

    it("uses the visitor's page when the event names none", async () => {
      await sendPlausibleEvent(
        { name: 'Signup' },
        { visitor: { url: 'https://app.example.com/onboarding?step=2' } },
      )

      expect(request().body.url).toBe('https://app.example.com/onboarding?step=2')
    })

    it("resolves a path against the visitor's page, so the host is the one being browsed", async () => {
      await sendPlausibleEvent(
        { name: 'pageview', url: '/settings' },
        { visitor: { url: 'https://app.example.com/dashboard' } },
      )

      expect(request().body.url).toBe('https://app.example.com/settings')
    })

    it('resolves a relative visitor page against the site before using it', async () => {
      await sendPlausibleEvent({ name: 'Signup' }, { visitor: { url: '/welcome' } })

      expect(request().body.url).toBe('https://example.com/welcome')
    })

    it('uses the siteUrl option as the site origin', async () => {
      await sendPlausibleEvent({ name: 'Signup' }, { siteUrl: 'https://app.example.com/' })
      await sendPlausibleEvent(
        { name: 'pageview', url: '/pricing' },
        { siteUrl: 'https://app.example.com' },
      )

      expect(request(0).body.url).toBe('https://app.example.com/')
      expect(request(1).body.url).toBe('https://app.example.com/pricing')
    })

    it('joins a path as text when the site is not a parseable origin', async () => {
      await sendPlausibleEvent({ name: 'pageview', url: '/login' }, { domain: 'my app' })

      expect(request().body).toMatchObject({ domain: 'my app', url: 'https://my app/login' })
    })
  })

  describe('domain and base URL', () => {
    it('prefers the domain option over PLAUSIBLE_DOMAIN', async () => {
      const result = await sendPlausibleEvent({ name: 'Signup' }, { domain: 'other.example.org' })

      expect(request().body).toMatchObject({
        domain: 'other.example.org',
        url: 'https://other.example.org/',
      })
      expect(result.domain).toBe('other.example.org')
    })

    it('falls back to PLAUSIBLE_DOMAIN when the domain option is blank', async () => {
      await sendPlausibleEvent({ name: 'Signup' }, { domain: '  ' })

      expect(request().body.domain).toBe('example.com')
    })

    it('ignores a scheme and a trailing slash in the domain', async () => {
      vi.stubEnv('PLAUSIBLE_DOMAIN', ' HTTPS://example.com/ ')

      await sendPlausibleEvent({ name: 'Signup' })

      expect(request().body).toMatchObject({ domain: 'example.com', url: 'https://example.com/' })
    })

    it('sends several comma-separated domains and takes the site origin from the first', async () => {
      vi.stubEnv('PLAUSIBLE_DOMAIN', 'example.com, http://rollup.example.com/ ,')

      await sendPlausibleEvent({ name: 'pageview', url: '/pricing' })

      expect(request().body).toMatchObject({
        domain: 'example.com,rollup.example.com',
        url: 'https://example.com/pricing',
      })
    })

    it('honors PLAUSIBLE_BASE_URL, trimming trailing slashes', async () => {
      vi.stubEnv('PLAUSIBLE_BASE_URL', 'https://stats.example.com//')

      await sendPlausibleEvent({ name: 'Signup' })

      expect(request().url).toBe('https://stats.example.com/api/event')
    })

    it('prefers the baseUrl option over PLAUSIBLE_BASE_URL', async () => {
      vi.stubEnv('PLAUSIBLE_BASE_URL', 'https://stats.example.com')

      await sendPlausibleEvent({ name: 'Signup' }, { baseUrl: 'http://localhost:8000/' })

      expect(request().url).toBe('http://localhost:8000/api/event')
    })

    it('reads the environment on every call, not at import time', async () => {
      await sendPlausibleEvent({ name: 'Signup' })
      vi.stubEnv('PLAUSIBLE_DOMAIN', 'late.example.com')
      vi.stubEnv('PLAUSIBLE_BASE_URL', 'https://late.example.com')
      await sendPlausibleEvent({ name: 'Signup' })

      expect(request(0).url).toBe('https://plausible.io/api/event')
      expect(request(0).body.domain).toBe('example.com')
      expect(request(1).url).toBe('https://late.example.com/api/event')
      expect(request(1).body.domain).toBe('late.example.com')
    })
  })

  describe('custom properties', () => {
    it('keeps scalars and turns dates, bigints, objects and arrays into text', async () => {
      await sendPlausibleEvent({
        name: 'Signup',
        props: {
          plan: 'pro',
          seats: 3,
          trial: false,
          at: new Date('2026-12-17T10:00:00.000Z'),
          big: 12345678901234567890n,
          tags: ['a', 'b'],
          nested: { id: 7, total: 9007199254740993n },
        },
      })

      expect(request().body.props).toEqual({
        plan: 'pro',
        seats: 3,
        trial: false,
        at: '2026-12-17T10:00:00.000Z',
        big: '12345678901234567890',
        tags: '["a","b"]',
        nested: '{"id":7,"total":"9007199254740993"}',
      })
    })

    it('leaves out values with nothing to send', async () => {
      const circular: Record<string, unknown> = {}
      circular.self = circular

      await sendPlausibleEvent({
        name: 'Signup',
        props: {
          empty: '',
          missing: undefined,
          nothing: null,
          nan: Number.NaN,
          infinite: Number.POSITIVE_INFINITY,
          badDate: new Date('nope'),
          fn: () => 1,
          symbol: Symbol('x'),
          circular,
          '': 'blank name',
          kept: 0,
        },
      })

      expect(request().body.props).toEqual({ kept: 0 })
    })

    it('omits props entirely when none remain', async () => {
      await sendPlausibleEvent({ name: 'Signup', props: { empty: '', nothing: null } })

      expect(request().body).not.toHaveProperty('props')
    })

    it('cuts values at 2000 characters without splitting a surrogate pair', async () => {
      const emoji = String.fromCodePoint(0x1f600)

      await sendPlausibleEvent({
        name: 'Signup',
        props: {
          long: 'x'.repeat(2500),
          exact: 'y'.repeat(2000),
          split: `${'z'.repeat(1999)}${emoji}`,
          json: { text: 'j'.repeat(3000) },
        },
      })

      const props = request().body.props as Record<string, string>
      expect(props.long).toBe('x'.repeat(2000))
      expect(props.exact).toBe('y'.repeat(2000))
      expect(props.split).toBe('z'.repeat(1999))
      expect(props.json).toHaveLength(2000)
    })

    it('leaves out a property whose name is longer than 300 characters', async () => {
      await sendPlausibleEvent({
        name: 'Signup',
        props: { ['k'.repeat(301)]: 'too long', ['k'.repeat(300)]: 'fits' },
      })

      expect(request().body.props).toEqual({ ['k'.repeat(300)]: 'fits' })
    })

    it('sends only the first 30 properties that have a value', async () => {
      const props: Record<string, unknown> = { skipped: null }
      for (let i = 1; i <= 35; i++) props[`p${i}`] = i

      await sendPlausibleEvent({ name: 'Signup', props })

      const sent = request().body.props as Record<string, number>
      expect(Object.keys(sent)).toHaveLength(30)
      expect(Object.keys(sent)[0]).toBe('p1')
      expect(sent.p30).toBe(30)
      expect(sent).not.toHaveProperty('p31')
    })
  })

  describe('dropped events', () => {
    it('reports how many events Plausible discarded', async () => {
      mockFetch.mockResolvedValueOnce(accepted({ 'x-plausible-dropped': '1' }))
      mockFetch.mockResolvedValueOnce(accepted({ 'x-plausible-dropped': '2' }))
      mockFetch.mockResolvedValueOnce(accepted({ 'x-plausible-dropped': 'yes' }))
      mockFetch.mockResolvedValueOnce(accepted({ 'x-plausible-dropped': '0' }))

      const results = [
        await sendPlausibleEvent({ name: 'Signup' }),
        await sendPlausibleEvent({ name: 'Signup' }),
        await sendPlausibleEvent({ name: 'Signup' }),
        await sendPlausibleEvent({ name: 'Signup' }),
      ]

      expect(results.map((result) => result.dropped)).toEqual([1, 2, 1, 0])
      expect(results.every((result) => result.status === 202)).toBe(true)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('treats an accepted event as sent even when the response body cannot be read', async () => {
      const response = accepted()
      vi.spyOn(response, 'text').mockRejectedValue(new Error('socket closed'))
      mockFetch.mockResolvedValueOnce(response)

      await expect(sendPlausibleEvent({ name: 'Signup' })).resolves.toMatchObject({
        status: 202,
        dropped: 0,
      })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('timeout', () => {
    it('gives each request 10 seconds by default, and never less than 100 ms', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')

      await sendPlausibleEvent({ name: 'Signup' })
      await sendPlausibleEvent({ name: 'Signup' }, { timeoutMs: 2_500 })
      await sendPlausibleEvent({ name: 'Signup' }, { timeoutMs: 1 })

      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([10_000, 2_500, 100])
      timeout.mockRestore()
    })

    it('aborts a request Plausible does not answer and reports it', async () => {
      mockFetch.mockImplementation(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          }),
      )

      await expect(
        sendPlausibleEvent({ name: 'Signup' }, { timeoutMs: 100 }),
      ).rejects.toMatchObject({ name: 'TimeoutError' })

      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'analytics-plausible',
        operation: 'send',
        error: { name: 'PlausibleError' },
      })
    })
  })

  describe('failures', () => {
    it('rejects with a tagged config-missing error when PLAUSIBLE_DOMAIN is not set', async () => {
      vi.stubEnv('PLAUSIBLE_DOMAIN', '')

      const error = await sendPlausibleEvent({ name: 'Signup' }).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('PLAUSIBLE_DOMAIN is not set')
      expect((error as Error).message).toContain('Plausible analytics is disabled')
      expect((error as Error).message).toContain('https://plausible.io/sites')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'analytics-plausible',
        operation: 'send',
        error: { name: 'PlausibleError' },
      })
    })

    it('treats a domain that is only a scheme as not set', async () => {
      vi.stubEnv('PLAUSIBLE_DOMAIN', 'https://')

      await expect(sendPlausibleEvent({ name: 'Signup' })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws PlausibleApiError for a 400 and reports it through trackBondFailure', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ errors: { url: ['is required'], domain: "can't be blank" } }),
          {
            status: 400,
            headers: { 'content-type': 'application/json' },
          },
        ),
      )

      const error = await sendPlausibleEvent({ name: 'Signup' }).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(PlausibleApiError)
      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({
        name: 'PlausibleApiError',
        status: 400,
        code: 'url',
        body: { errors: { url: ['is required'], domain: ["can't be blank"] }, error: undefined },
        message: "Plausible API error 400 (url): url is required; domain can't be blank",
      })
      // Not tagged for the API middleware: Plausible's status must not be echoed to the caller.
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'analytics-plausible',
        operation: 'send',
        error: { name: 'PlausibleHttp400' },
      })
    })

    it('throws PlausibleApiError for a 5xx with a non-JSON body', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(`  Bad Gateway ${'x'.repeat(500)}`, { status: 502 }),
      )

      const error = await sendPlausibleEvent({ name: 'Signup' }).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(PlausibleApiError)
      expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
      expect((error as Error).message).toBe(
        `Plausible API error 502: Bad Gateway ${'x'.repeat(288)}`,
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'analytics-plausible',
        operation: 'send',
        error: { name: 'PlausibleHttp502' },
      })
    })

    it('describes an error body that carries a single message, or none', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429 }),
      )
      mockFetch.mockResolvedValueOnce(new Response('', { status: 500 }))
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ errors: { url: [42], name: null } }), { status: 400 }),
      )
      mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(['nope']), { status: 400 }))

      const messages: string[] = []
      for (let i = 0; i < 4; i++) {
        const error = await sendPlausibleEvent({ name: 'Signup' }).catch(
          (caught: unknown) => caught,
        )
        expect(error).toBeInstanceOf(PlausibleApiError)
        messages.push((error as Error).message)
      }

      expect(messages).toEqual([
        'Plausible API error 429: Too many requests',
        'Plausible API error 500: no response body',
        'Plausible API error 400: {"errors":{"url":[42],"name":null}}',
        'Plausible API error 400: ["nope"]',
      ])
    })

    it('rethrows a network failure and reports it through trackBondFailure', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(failure)

      await expect(sendPlausibleEvent({ name: 'Signup' })).rejects.toBe(failure)

      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'analytics-plausible',
        operation: 'send',
        error: { name: 'PlausibleError' },
      })
    })

    it('does not report a failed bond.failure event, which would come back through this provider', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
      mockFetch.mockResolvedValueOnce(new Response('down', { status: 503 }))

      await expect(sendPlausibleEvent({ name: 'bond.failure' })).rejects.toThrow('fetch failed')
      await expect(sendPlausibleEvent({ name: 'bond.failure' })).rejects.toBeInstanceOf(
        PlausibleApiError,
      )

      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('does not call trackBondFailure when the event is accepted', async () => {
      await sendPlausibleEvent({ name: 'Signup' })

      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })
})
