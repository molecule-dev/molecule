/**
 * Tests for the Calendly HTTP client: auth, URLs, error mapping, telemetry,
 * pagination and the cached current-user lookup.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { calendlyCollection, resolveUserUri } from '../client.js'
import {
  CALENDLY_DEFAULT_BASE_URL,
  CALENDLY_MAX_PAGES,
  CALENDLY_PAGE_SIZE,
  CALENDLY_TIMEOUT_MS,
  CalendlyApiError,
  calendlyRequest,
} from '../index.js'
import {
  calendlyUser,
  callAt,
  callLines,
  collectionResponse,
  errorResponse,
  jsonResponse,
  mockFetch,
  rejectionOf,
  resourceResponse,
  respondWith,
  testToken,
  useCalendlyTestEnv,
  USER_URI,
} from './helpers.js'

const get = (operation = 'op', extra: Partial<Parameters<typeof calendlyRequest>[0]> = {}) =>
  calendlyRequest({ operation, method: 'GET', path: '/scheduled_events/EV1', ...extra })

describe('calendlyRequest', () => {
  useCalendlyTestEnv()

  describe('request', () => {
    it('sends the bearer token, refuses redirects and sets a timeout signal', async () => {
      respondWith(resourceResponse({}))

      await get()

      const call = callAt(0)
      expect(`${call.url.origin}${call.path}`).toBe(
        `${CALENDLY_DEFAULT_BASE_URL}/scheduled_events/EV1`,
      )
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Bearer ${testToken()}`)
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
      expect(CALENDLY_DEFAULT_BASE_URL).toBe('https://api.calendly.com')
    })

    it('sends a JSON body with a JSON content type only when there is a body', async () => {
      respondWith(resourceResponse({}), resourceResponse({}, 201))

      await get()
      await calendlyRequest({ operation: 'op', method: 'POST', path: '/invitees', body: { a: 1 } })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).headers.get('content-type')).toBe('application/json')
      expect(callAt(1).body).toEqual({ a: 1 })
    })

    it('encodes query parameters and leaves undefined ones out', async () => {
      respondWith(resourceResponse({}))

      await get('op', { query: { user: USER_URI, page_token: undefined, q: 'a&b=c' } })

      expect(callAt(0).query).toEqual({ user: USER_URI, q: 'a&b=c' })
    })

    it('honors CALENDLY_BASE_URL and trims trailing slashes', async () => {
      process.env.CALENDLY_BASE_URL = 'https://calendly-proxy.example.com/api//'
      respondWith(resourceResponse({}))

      await get()

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
        'https://calendly-proxy.example.com/api/scheduled_events/EV1',
      )
    })

    it('reads the token and base URL on each call, not at import time', async () => {
      respondWith(resourceResponse({}), resourceResponse({}))

      await get()
      process.env.CALENDLY_ACCESS_TOKEN = 'eyJ.rotated.sig'
      process.env.CALENDLY_BASE_URL = 'https://proxy.example.com'
      await get()

      expect(callAt(1).headers.get('authorization')).toBe('Bearer eyJ.rotated.sig')
      expect(callAt(1).url.origin).toBe('https://proxy.example.com')
    })

    it('returns the status, parsed body, raw text and headers of a 2xx response', async () => {
      respondWith(resourceResponse({ uri: 'x' }, 201))

      const response = await get()

      expect(response).toMatchObject({
        status: 201,
        body: { resource: { uri: 'x' } },
        text: '{"resource":{"uri":"x"}}',
      })
      expect(response.headers.get('content-type')).toBe('application/json')
    })

    it('returns an empty body as undefined', async () => {
      respondWith(jsonResponse(204))

      await expect(get()).resolves.toMatchObject({ status: 204, body: undefined, text: '' })
    })

    it('hands an accepted non-2xx status back without reporting it', async () => {
      respondWith(
        errorResponse(
          404,
          'Resource Not Found',
          'The server could not find the requested resource.',
        ),
      )

      const response = await get('getBooking', { accept: [404] })

      expect(response.status).toBe(404)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('missing token', () => {
    it('throws the tagged config-missing error naming CALENDLY_ACCESS_TOKEN without calling Calendly', async () => {
      delete process.env.CALENDLY_ACCESS_TOKEN

      const error = await rejectionOf(() => get())

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('CALENDLY_ACCESS_TOKEN')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats an empty token as missing', async () => {
      process.env.CALENDLY_ACCESS_TOKEN = ''

      await expect(get()).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it('throws CalendlyApiError with status, title, details and operation, and tracks it', async () => {
      respondWith(
        errorResponse(400, 'Invalid Argument', 'The supplied parameters are invalid.', [
          { parameter: 'start_time', message: 'must be in the future' },
          { message: 'second problem' },
        ]),
      )

      const error = await rejectionOf(() => get('createBooking'))

      expect(error).toBeInstanceOf(CalendlyApiError)
      expect(error).toMatchObject({
        name: 'CalendlyApiError',
        status: 400,
        title: 'Invalid Argument',
        operation: 'createBooking',
        retryAfterSeconds: undefined,
        bookingUid: undefined,
      })
      expect((error as Error).message).toBe(
        'Calendly API error 400 (Invalid Argument) during createBooking: The supplied parameters ' +
          'are invalid. (start_time: must be in the future; second problem)',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'scheduling-calendly',
        operation: 'createBooking',
        error: { name: 'CalendlyHttp400' },
        detail: 'Invalid Argument',
      })
    })

    it('reads retryAfterSeconds from X-RateLimit-Reset on a 429', async () => {
      respondWith(
        errorResponse(429, 'Too Many Requests', 'Rate limit exceeded', undefined, {
          'X-RateLimit-Limit': '500',
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': '42',
        }),
      )

      const error = await rejectionOf(() => get())

      expect(error).toMatchObject({ status: 429, retryAfterSeconds: 42 })
    })

    it('prefers Retry-After over X-RateLimit-Reset on a 429', async () => {
      respondWith(
        errorResponse(429, 'Too Many Requests', 'Rate limit exceeded', undefined, {
          'Retry-After': '7',
          'X-RateLimit-Reset': '60',
        }),
      )

      await expect(get()).rejects.toMatchObject({ retryAfterSeconds: 7 })
    })

    it('reports no retryAfterSeconds outside a 429', async () => {
      respondWith(errorResponse(503, 'Unavailable', 'Down', undefined, { 'Retry-After': '7' }))

      await expect(get()).rejects.toMatchObject({ status: 503, retryAfterSeconds: undefined })
    })

    it('is not tagged with statusCode or errorKey (the API answers its generic 500)', async () => {
      respondWith(errorResponse(403, 'Permission Denied', 'You do not have permission'))

      const error = await rejectionOf(() => get())

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('never sends the token or Calendly message text to telemetry', async () => {
      respondWith(errorResponse(400, 'Invalid Argument', 'grace@example.com is already booked'))

      await rejectionOf(() => get())

      const reported = JSON.stringify(vi.mocked(trackBondFailure).mock.calls)
      expect(reported).not.toContain(testToken())
      expect(reported).not.toContain('grace@example.com')
    })

    it('truncates a long Calendly message to 500 characters', async () => {
      respondWith(errorResponse(400, 'Invalid Argument', 'x'.repeat(1000)))

      const error = await rejectionOf(() => get())

      expect((error as Error).message).toBe(
        `Calendly API error 400 (Invalid Argument) during op: ${'x'.repeat(500)}`,
      )
    })

    it('keeps the start of a non-JSON error body and reports no title', async () => {
      respondWith(new Response('<html>502 Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(() => get())

      expect(error).toMatchObject({
        status: 502,
        title: undefined,
        body: '<html>502 Bad Gateway</html>',
      })
      expect((error as Error).message).toBe('Calendly API error 502 during op')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'scheduling-calendly',
        operation: 'op',
        error: { name: 'CalendlyHttp502' },
      })
    })

    it('throws a non-2xx status the call did not list in accept', async () => {
      respondWith(
        errorResponse(
          404,
          'Resource Not Found',
          'The server could not find the requested resource.',
        ),
      )

      await expect(get('op', { accept: [403] })).rejects.toMatchObject({
        status: 404,
        title: 'Resource Not Found',
      })
    })

    it('throws CalendlyApiError for a network failure and tracks it', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() => get('getBooking'))

      expect(error).toBeInstanceOf(CalendlyApiError)
      expect(error).toMatchObject({ status: undefined, cause })
      expect((error as Error).message).toBe(
        'Calendly getBooking request failed before a response arrived',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'scheduling-calendly',
        operation: 'getBooking',
        error: { name: 'CalendlyNetworkError' },
      })
    })

    it('throws CalendlyApiError for a timeout and tracks it as one', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() => get())

      expect((error as Error).message).toBe(`Calendly op timed out after ${CALENDLY_TIMEOUT_MS} ms`)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'scheduling-calendly',
        operation: 'op',
        error: { name: 'CalendlyTimeout' },
      })
    })

    it('throws CalendlyApiError for a redirect refused by fetch', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('unexpected redirect'))

      await expect(get()).rejects.toBeInstanceOf(CalendlyApiError)
    })
  })
})

describe('calendlyCollection', () => {
  useCalendlyTestEnv()

  const list = () =>
    calendlyCollection({ operation: 'op', method: 'GET', path: '/event_types', query: { a: '1' } })

  it('asks for the largest page and follows next_page_token against the configured base URL', async () => {
    process.env.CALENDLY_BASE_URL = 'https://proxy.example.com'
    respondWith(
      collectionResponse([1, 2], 'tok2'),
      collectionResponse([3], 'tok3'),
      collectionResponse([]),
    )

    await expect(list()).resolves.toEqual([1, 2, 3])

    expect(recordedQueries()).toEqual([
      { a: '1', count: String(CALENDLY_PAGE_SIZE) },
      { a: '1', count: '100', page_token: 'tok2' },
      { a: '1', count: '100', page_token: 'tok3' },
    ])
    // Never the next_page URL from the body: every page goes to the configured host.
    expect(
      mockFetch.mock.calls.every(([url]) =>
        String(url).startsWith('https://proxy.example.com/event_types?'),
      ),
    ).toBe(true)
  })

  it('throws CalendlyApiError for a page that is not a collection', async () => {
    respondWith(jsonResponse(200, { resource: {} }))

    const error = await rejectionOf(list)

    expect(error).toBeInstanceOf(CalendlyApiError)
    expect((error as Error).message).toBe(
      'Calendly op returned a body that is not a Calendly { collection, pagination } list',
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'scheduling-calendly',
      operation: 'op',
      error: { name: 'CalendlyInvalidResponse' },
    })
  })

  it(`stops after ${CALENDLY_MAX_PAGES} pages instead of looping forever`, async () => {
    mockFetch.mockImplementation(async () => collectionResponse([0], 'again'))

    const error = await rejectionOf(list)

    expect(error).toBeInstanceOf(CalendlyApiError)
    expect((error as Error).message).toBe(
      `Calendly op returned more than ${CALENDLY_MAX_PAGES} pages; stopped listing`,
    )
    expect(mockFetch).toHaveBeenCalledTimes(CALENDLY_MAX_PAGES)
  })
})

describe('resolveUserUri', () => {
  useCalendlyTestEnv()

  it('looks the token owner up once with GET /users/me and caches it per token', async () => {
    respondWith(resourceResponse(calendlyUser()))

    await expect(resolveUserUri('listEventTypes')).resolves.toBe(USER_URI)
    await expect(resolveUserUri('listEventTypes')).resolves.toBe(USER_URI)

    expect(callLines()).toEqual(['GET /users/me'])
  })

  it('looks the user up again for another token', async () => {
    respondWith(
      resourceResponse(calendlyUser()),
      resourceResponse(calendlyUser({ uri: 'https://api.calendly.com/users/OTHERAAAAAAAAAAA' })),
    )

    await resolveUserUri('op')
    process.env.CALENDLY_ACCESS_TOKEN = 'eyJ.another-token.sig'

    await expect(resolveUserUri('op')).resolves.toBe(
      'https://api.calendly.com/users/OTHERAAAAAAAAAAA',
    )
    expect(callLines()).toEqual(['GET /users/me', 'GET /users/me'])
  })

  it('does not cache a failed lookup', async () => {
    respondWith(
      errorResponse(401, 'Unauthenticated', 'The access token is invalid'),
      resourceResponse(calendlyUser()),
    )

    await expect(resolveUserUri('op')).rejects.toMatchObject({ status: 401, operation: 'op' })
    await expect(resolveUserUri('op')).resolves.toBe(USER_URI)
  })

  it('throws CalendlyApiError when /users/me has no uri', async () => {
    respondWith(resourceResponse(calendlyUser({ uri: null })))

    await expect(resolveUserUri('op')).rejects.toBeInstanceOf(CalendlyApiError)
  })

  it('uses CALENDLY_USER_URI without a lookup', async () => {
    process.env.CALENDLY_USER_URI = 'https://api.calendly.com/users/MEMBERAAAAAAAAAA'

    await expect(resolveUserUri('op')).resolves.toBe(
      'https://api.calendly.com/users/MEMBERAAAAAAAAAA',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects a CALENDLY_USER_URI that is not a Calendly user URI, naming the variable', async () => {
    process.env.CALENDLY_USER_URI = 'ada@example.com'

    await expect(resolveUserUri('op')).rejects.toThrow(
      /CALENDLY_USER_URI must be a Calendly user URI/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

/**
 * The query of every fetch call so far.
 * @returns One query object per call.
 */
const recordedQueries = (): Record<string, string>[] =>
  mockFetch.mock.calls.map(([url]) => Object.fromEntries(new URL(String(url)).searchParams))
