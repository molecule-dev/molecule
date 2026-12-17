/**
 * Tests for the Zendesk HTTP client: auth, base URL and subdomain checks, error mapping and
 * telemetry.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import {
  ZENDESK_SUBDOMAIN_PATTERN,
  ZENDESK_TIMEOUT_MS,
  ZendeskApiError,
  zendeskRequest,
} from '../index.js'
import {
  API_TOKEN,
  BASE_URL,
  BASIC_AUTH,
  callAt,
  errorResponse,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  useZendeskTestEnv,
} from './helpers.js'

/**
 * Runs one GET and returns what it threw.
 * @returns The rejection value.
 */
const failedGet = (): Promise<unknown> =>
  rejectionOf(() => zendeskRequest({ operation: 'op', method: 'GET', path: '/a.json' }))

describe('zendeskRequest', () => {
  useZendeskTestEnv()

  describe('request', () => {
    it('sends Basic <email>/token:<api token>, refuses redirects and sets a timeout', async () => {
      respondWith(jsonResponse(200, { ok: true }))

      await zendeskRequest({ operation: 'getContact', method: 'GET', path: '/users/1.json' })

      const call = callAt(0)
      expect(String(call.url)).toBe(`${BASE_URL}/users/1.json`)
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(BASIC_AUTH)
      expect(Buffer.from(BASIC_AUTH.slice('Basic '.length), 'base64').toString('utf8')).toBe(
        `support-bot@acme.com/token:${API_TOKEN}`,
      )
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
    })

    it('sends a Bearer token instead when ZENDESK_ACCESS_TOKEN is set', async () => {
      process.env.ZENDESK_ACCESS_TOKEN = 'oauth-access-token-123'
      delete process.env.ZENDESK_EMAIL
      delete process.env.ZENDESK_API_TOKEN
      respondWith(jsonResponse(200, {}))

      await zendeskRequest({ operation: 'op', method: 'GET', path: '/a.json' })

      expect(callAt(0).headers.get('authorization')).toBe('Bearer oauth-access-token-123')
    })

    it('accepts the "email/token" form pasted into ZENDESK_EMAIL and trims settings', async () => {
      process.env.ZENDESK_EMAIL = ' support-bot@acme.com/token\n'
      process.env.ZENDESK_API_TOKEN = `${API_TOKEN}\n`
      process.env.ZENDESK_SUBDOMAIN = ' ACME '
      respondWith(jsonResponse(200, {}))

      await zendeskRequest({ operation: 'op', method: 'GET', path: '/a.json' })

      expect(callAt(0).headers.get('authorization')).toBe(BASIC_AUTH)
      expect(callAt(0).url.origin).toBe('https://acme.zendesk.com')
    })

    it('sends a JSON body with a JSON content type only when there is a body', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await zendeskRequest({ operation: 'op', method: 'GET', path: '/a.json' })
      await zendeskRequest({ operation: 'op', method: 'PUT', path: '/b.json', body: { x: 1 } })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).headers.get('content-type')).toBe('application/json')
      expect(callAt(1).body).toEqual({ x: 1 })
    })

    it('encodes query parameters and leaves undefined ones out', async () => {
      respondWith(jsonResponse(200, {}))

      await zendeskRequest({
        operation: 'op',
        method: 'GET',
        path: '/a.json',
        query: { 'page[size]': '100', 'page[after]': undefined, q: 'a&b=c' },
      })

      expect(callAt(0).query).toEqual({ 'page[size]': '100', q: 'a&b=c' })
    })

    it('reads the settings on each call, not at import time', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await zendeskRequest({ operation: 'op', method: 'GET', path: '/a.json' })
      process.env.ZENDESK_SUBDOMAIN = 'other'
      process.env.ZENDESK_API_TOKEN = 'rotated-token'
      await zendeskRequest({ operation: 'op', method: 'GET', path: '/a.json' })

      expect(callAt(1).url.origin).toBe('https://other.zendesk.com')
      expect(callAt(1).headers.get('authorization')).toBe(
        `Basic ${Buffer.from('support-bot@acme.com/token:rotated-token').toString('base64')}`,
      )
    })

    it('returns the status, parsed body and headers of a 2xx response', async () => {
      respondWith(jsonResponse(201, { ticket: { id: 1 } }, { 'X-Request-Id': 'req-1' }))

      const response = await zendeskRequest({
        operation: 'op',
        method: 'POST',
        path: '/a.json',
        body: {},
      })

      expect(response.status).toBe(201)
      expect(response.body).toEqual({ ticket: { id: 1 } })
      expect(response.headers.get('x-request-id')).toBe('req-1')
    })

    it('hands an accepted non-2xx status back instead of throwing or tracking it', async () => {
      respondWith(errorResponse(404, 'RecordNotFound', 'Not found'))

      const response = await zendeskRequest({
        operation: 'op',
        method: 'GET',
        path: '/a.json',
        accept: [404],
      })

      expect(response.status).toBe(404)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('base URL', () => {
    it.each([
      ['a full host', 'acme.zendesk.com', /set it to "acme"/],
      ['a URL', 'https://acme.zendesk.com/', /set it to "acme"/],
      ['another host', 'evil.example', /only your Zendesk subdomain/],
      ['a fragment that would cut the host', 'evil.example#', /only your Zendesk subdomain/],
      ['userinfo', 'x@evil.example', /only your Zendesk subdomain/],
      ['a path', 'acme/../evil', /only your Zendesk subdomain/],
      ['a port', 'acme:8443', /only your Zendesk subdomain/],
      ['a leading hyphen', '-acme', /only your Zendesk subdomain/],
      ['a label over 63 characters', 'a'.repeat(64), /only your Zendesk subdomain/],
    ])(
      'refuses %s in ZENDESK_SUBDOMAIN before any request (no host injection)',
      async (_label, subdomain, message) => {
        process.env.ZENDESK_SUBDOMAIN = subdomain

        const error = await failedGet()

        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect((error as Error).message).toMatch(/^ZENDESK_SUBDOMAIN /)
        expect((error as Error).message).toMatch(message)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('accepts a 63-character label with inner hyphens', async () => {
      const subdomain = `a${'-b'.repeat(30)}-c`
      expect(subdomain).toHaveLength(63)
      expect(ZENDESK_SUBDOMAIN_PATTERN.test(subdomain)).toBe(true)
      process.env.ZENDESK_SUBDOMAIN = subdomain
      respondWith(jsonResponse(200, {}))

      await zendeskRequest({ operation: 'op', method: 'GET', path: '/a.json' })

      expect(callAt(0).url.hostname).toBe(`${subdomain}.zendesk.com`)
    })

    it('uses ZENDESK_BASE_URL instead of the subdomain, trimming trailing slashes', async () => {
      process.env.ZENDESK_BASE_URL = 'https://support.acme.com/api/v2//'
      delete process.env.ZENDESK_SUBDOMAIN
      respondWith(jsonResponse(200, {}))

      await zendeskRequest({ operation: 'op', method: 'GET', path: '/users/me.json' })

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
        'https://support.acme.com/api/v2/users/me.json',
      )
    })

    it.each([
      ['not a URL', 'acme.zendesk.com/api/v2'],
      ['no /api/v2 path', 'https://acme.zendesk.com'],
      ['credentials', 'https://' + 'user:pass' + '@acme.zendesk.com/api/v2'],
      ['a query', 'https://acme.zendesk.com/api/v2?x=1'],
      ['a fragment', 'https://acme.zendesk.com/api/v2#x'],
      ['another protocol', 'ftp://acme.zendesk.com/api/v2'],
    ])('refuses a ZENDESK_BASE_URL with %s', async (_label, value) => {
      process.env.ZENDESK_BASE_URL = value

      const error = await failedGet()

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(/^ZENDESK_BASE_URL /)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('missing or malformed credentials', () => {
    it.each([
      ['ZENDESK_SUBDOMAIN', () => delete process.env.ZENDESK_SUBDOMAIN],
      ['ZENDESK_API_TOKEN', () => delete process.env.ZENDESK_API_TOKEN],
      ['ZENDESK_EMAIL', () => delete process.env.ZENDESK_EMAIL],
      ['ZENDESK_API_TOKEN', () => (process.env.ZENDESK_API_TOKEN = '  ')],
    ])(
      'throws the tagged config-missing error naming %s without calling Zendesk',
      async (key, unset) => {
        unset()

        const error = await failedGet()

        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect((error as Error).message).toContain(`${key} is not set`)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it.each([
      ['ZENDESK_EMAIL', 'not-an-email'],
      ['ZENDESK_API_TOKEN', 'two words'],
      ['ZENDESK_ACCESS_TOKEN', 'line\nbreak'],
    ])('refuses a malformed %s without echoing it', async (key, value) => {
      process.env[key] = value

      const error = await failedGet()

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(new RegExp(`^${key} `))
      expect((error as Error).message).not.toContain(value)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it('throws ZendeskApiError with status, code, request id and Retry-After, and tracks it', async () => {
      respondWith(
        jsonResponse(
          429,
          {
            error: 'APIRateLimitExceeded',
            description: 'Number of allowed API requests per minute exceeded',
          },
          { 'Retry-After': '37', 'X-Request-Id': 'req-429' },
        ),
      )

      const error = await rejectionOf(() =>
        zendeskRequest({ operation: 'getConversation', method: 'GET', path: '/a.json' }),
      )

      expect(error).toBeInstanceOf(ZendeskApiError)
      expect(error).toMatchObject({
        name: 'ZendeskApiError',
        status: 429,
        code: 'APIRateLimitExceeded',
        requestId: 'req-429',
        retryAfter: 37,
        operation: 'getConversation',
      })
      expect((error as Error).message).toBe(
        'Zendesk API error 429 (APIRateLimitExceeded) during getConversation: Number of allowed API requests per minute exceeded',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'support-zendesk',
        operation: 'getConversation',
        error: { name: 'ZendeskHttp429' },
        detail: 'APIRateLimitExceeded',
      })
    })

    it('reads the first validation detail of a RecordInvalid body', async () => {
      respondWith(
        errorResponse(422, 'RecordInvalid', 'Record validation errors', {
          requester: [{ description: 'Requester: is invalid', error: 'InvalidValue' }],
        }),
      )

      const error = await failedGet()

      expect(error).toMatchObject({ status: 422, code: 'RecordInvalid', retryAfter: undefined })
      expect((error as Error).message).toBe(
        'Zendesk API error 422 (RecordInvalid) during op: Record validation errors: Requester: is invalid',
      )
    })

    it('reads the { error: { title, message } } and { errors: [...] } body shapes', async () => {
      respondWith(
        jsonResponse(403, {
          error: { title: 'Forbidden', message: 'You do not have access to this page.' },
        }),
        jsonResponse(400, {
          errors: [
            {
              code: 'InvalidPaginationParameter',
              title: 'Invalid',
              detail: 'page[size] is too big',
            },
          ],
        }),
      )

      const forbidden = await failedGet()
      const invalid = await failedGet()

      expect(forbidden).toMatchObject({ status: 403, code: 'Forbidden' })
      expect((forbidden as Error).message).toBe(
        'Zendesk API error 403 (Forbidden) during op: You do not have access to this page.',
      )
      expect(invalid).toMatchObject({ status: 400, code: 'InvalidPaginationParameter' })
      expect((invalid as Error).message).toContain('page[size] is too big')
    })

    it('is not tagged with statusCode or errorKey (the API answers its generic 500)', async () => {
      respondWith(errorResponse(401, "Couldn't authenticate you", ''))

      const error = await failedGet()

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('keeps the start of a non-JSON error body and reports no code', async () => {
      respondWith(new Response('<html>502 Bad Gateway</html>', { status: 502 }))

      const error = await failedGet()

      expect(error).toMatchObject({
        status: 502,
        code: undefined,
        requestId: undefined,
        body: '<html>502 Bad Gateway</html>',
      })
      expect((error as Error).message).toBe('Zendesk API error 502 during op')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'support-zendesk',
        operation: 'op',
        error: { name: 'ZendeskHttp502' },
      })
    })

    it('throws a non-2xx status the call did not list in accept', async () => {
      respondWith(errorResponse(404, 'RecordNotFound', 'Not found'))

      await expect(
        zendeskRequest({ operation: 'op', method: 'GET', path: '/a.json', accept: [422] }),
      ).rejects.toMatchObject({ status: 404, code: 'RecordNotFound' })
    })

    it('throws ZendeskApiError for a network failure (a refused redirect included) and tracks it', async () => {
      const cause = new TypeError('fetch failed', { cause: new Error('unexpected redirect') })
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() =>
        zendeskRequest({ operation: 'getContact', method: 'GET', path: '/a.json' }),
      )

      expect(error).toBeInstanceOf(ZendeskApiError)
      expect(error).toMatchObject({ status: undefined, cause })
      expect((error as Error).message).toBe(
        'Zendesk getContact request failed before a response arrived',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'support-zendesk',
        operation: 'getContact',
        error: { name: 'ZendeskNetworkError' },
      })
    })

    it('throws ZendeskApiError for a timeout and tracks it as one', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await failedGet()

      expect((error as Error).message).toBe(`Zendesk op timed out after ${ZENDESK_TIMEOUT_MS} ms`)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'support-zendesk',
        operation: 'op',
        error: { name: 'ZendeskTimeout' },
      })
    })

    it('throws when reading the response body fails', async () => {
      const broken = new Response('{}', { status: 200 })
      vi.spyOn(broken, 'text').mockRejectedValue(new TypeError('terminated'))
      respondWith(broken)

      await expect(failedGet()).resolves.toBeInstanceOf(ZendeskApiError)
    })

    it('never puts a credential in the error or the telemetry', async () => {
      respondWith(errorResponse(401, "Couldn't authenticate you", 'Invalid credentials'))

      const error = await failedGet()

      const seen = JSON.stringify({ message: (error as Error).message, ...(error as object) })
      expect(seen).not.toContain(API_TOKEN)
      expect(seen).not.toContain(BASIC_AUTH.slice('Basic '.length))
      const tracked = JSON.stringify(vi.mocked(trackBondFailure).mock.calls)
      expect(tracked).not.toContain(API_TOKEN)
      expect(tracked).not.toContain(BASIC_AUTH.slice('Basic '.length))
    })
  })
})
