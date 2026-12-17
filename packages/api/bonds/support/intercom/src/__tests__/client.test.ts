/**
 * Tests for the Intercom HTTP client: auth, version pinning, URLs, error mapping and telemetry.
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
  INTERCOM_API_VERSION,
  INTERCOM_DEFAULT_BASE_URL,
  INTERCOM_TIMEOUT_MS,
  IntercomApiError,
  intercomRequest,
} from '../index.js'
import {
  callAt,
  errorResponse,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  TOKEN,
  useIntercomTestEnv,
} from './helpers.js'

describe('intercomRequest', () => {
  useIntercomTestEnv()

  describe('request', () => {
    it('sends the bearer token and Intercom-Version 2.11, refuses redirects and sets a timeout', async () => {
      respondWith(jsonResponse(200, { ok: true }))

      await intercomRequest({ operation: 'getContact', method: 'GET', path: '/contacts/abc' })

      const call = callAt(0)
      expect(INTERCOM_API_VERSION).toBe('2.11')
      expect(call.url.origin + call.path).toBe(`${INTERCOM_DEFAULT_BASE_URL}/contacts/abc`)
      expect(INTERCOM_DEFAULT_BASE_URL).toBe('https://api.intercom.io')
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
      expect(call.headers.get('intercom-version')).toBe('2.11')
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
    })

    it('sends a JSON body with a JSON content type only when there is a body', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await intercomRequest({ operation: 'op', method: 'GET', path: '/a' })
      await intercomRequest({ operation: 'op', method: 'POST', path: '/b', body: { x: 1 } })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).headers.get('content-type')).toBe('application/json')
      expect(callAt(1).body).toEqual({ x: 1 })
    })

    it('encodes query parameters and leaves undefined ones out', async () => {
      respondWith(jsonResponse(200, {}))

      await intercomRequest({
        operation: 'op',
        method: 'GET',
        path: '/a',
        query: { display_as: 'plaintext', page: undefined, q: 'a&b=c' },
      })

      expect(callAt(0).query).toEqual({ display_as: 'plaintext', q: 'a&b=c' })
    })

    it('honors INTERCOM_BASE_URL and trims its trailing slashes', async () => {
      process.env.INTERCOM_BASE_URL = 'https://api.eu.intercom.io//'
      respondWith(jsonResponse(200, {}))

      await intercomRequest({ operation: 'op', method: 'GET', path: '/me' })

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe('https://api.eu.intercom.io/me')
    })

    it('reads the token and base URL on each call, not at import time', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await intercomRequest({ operation: 'op', method: 'GET', path: '/a' })
      process.env.INTERCOM_ACCESS_TOKEN = 'rotated-token'
      process.env.INTERCOM_BASE_URL = 'https://proxy.example.com'
      await intercomRequest({ operation: 'op', method: 'GET', path: '/a' })

      expect(callAt(1).headers.get('authorization')).toBe('Bearer rotated-token')
      expect(callAt(1).url.origin).toBe('https://proxy.example.com')
    })

    it('returns the status and parsed body of a 2xx response', async () => {
      respondWith(jsonResponse(200, { id: 'abc' }))

      await expect(
        intercomRequest({ operation: 'op', method: 'POST', path: '/a', body: {} }),
      ).resolves.toEqual({ status: 200, body: { id: 'abc' } })
    })

    it('returns an empty body as undefined', async () => {
      respondWith(jsonResponse(204))

      await expect(
        intercomRequest({ operation: 'op', method: 'DELETE', path: '/a' }),
      ).resolves.toEqual({ status: 204, body: undefined })
    })

    it('hands an accepted non-2xx status back instead of throwing or tracking it', async () => {
      respondWith(errorResponse(404, 'not_found', 'User Not Found'))

      const response = await intercomRequest({
        operation: 'op',
        method: 'GET',
        path: '/a',
        accept: [404],
      })

      expect(response.status).toBe(404)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('missing token', () => {
    it('throws the tagged config-missing error naming INTERCOM_ACCESS_TOKEN without calling Intercom', async () => {
      delete process.env.INTERCOM_ACCESS_TOKEN

      const error = await rejectionOf(() =>
        intercomRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('INTERCOM_ACCESS_TOKEN')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats an empty token as missing', async () => {
      process.env.INTERCOM_ACCESS_TOKEN = ''

      await expect(
        intercomRequest({ operation: 'op', method: 'GET', path: '/a' }),
      ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it('throws IntercomApiError with status, code and request id, and tracks it', async () => {
      respondWith(
        errorResponse(429, 'rate_limit_exceeded', 'Exceeded rate limit of 167 in 10_seconds'),
      )

      const error = await rejectionOf(() =>
        intercomRequest({ operation: 'getConversation', method: 'GET', path: '/a' }),
      )

      expect(error).toBeInstanceOf(IntercomApiError)
      expect(error).toMatchObject({
        name: 'IntercomApiError',
        status: 429,
        code: 'rate_limit_exceeded',
        requestId: '000ifl5mf6h1sefbhv80',
        operation: 'getConversation',
      })
      expect((error as Error).message).toBe(
        'Intercom API error 429 (rate_limit_exceeded) during getConversation: Exceeded rate limit of 167 in 10_seconds',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'support-intercom',
        operation: 'getConversation',
        error: { name: 'IntercomHttp429' },
        detail: 'rate_limit_exceeded',
      })
    })

    it('is not tagged with statusCode or errorKey (the API answers its generic 500)', async () => {
      respondWith(errorResponse(400, 'parameter_invalid', "Custom attribute 'plan' does not exist"))

      const error = await rejectionOf(() =>
        intercomRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('keeps the start of a non-JSON error body and reports no code', async () => {
      respondWith(new Response('<html>502 Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(() =>
        intercomRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({
        status: 502,
        code: undefined,
        requestId: undefined,
        body: '<html>502 Bad Gateway</html>',
      })
      expect((error as Error).message).toBe('Intercom API error 502 during op')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'support-intercom',
        operation: 'op',
        error: { name: 'IntercomHttp502' },
      })
    })

    it('throws a non-2xx status the call did not list in accept', async () => {
      respondWith(errorResponse(404, 'not_found', 'Resource Not Found'))

      await expect(
        intercomRequest({ operation: 'op', method: 'GET', path: '/a', accept: [409] }),
      ).rejects.toMatchObject({ status: 404, code: 'not_found' })
    })

    it('throws IntercomApiError for a network failure and tracks it', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() =>
        intercomRequest({ operation: 'getContact', method: 'GET', path: '/a' }),
      )

      expect(error).toBeInstanceOf(IntercomApiError)
      expect(error).toMatchObject({ status: undefined, cause })
      expect((error as Error).message).toBe(
        'Intercom getContact request failed before a response arrived',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'support-intercom',
        operation: 'getContact',
        error: { name: 'IntercomNetworkError' },
      })
    })

    it('throws IntercomApiError for a timeout and tracks it as one', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() =>
        intercomRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect((error as Error).message).toBe(`Intercom op timed out after ${INTERCOM_TIMEOUT_MS} ms`)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'support-intercom',
        operation: 'op',
        error: { name: 'IntercomTimeout' },
      })
    })

    it('throws when reading the response body fails', async () => {
      const broken = new Response('{}', { status: 200 })
      vi.spyOn(broken, 'text').mockRejectedValue(new TypeError('terminated'))
      respondWith(broken)

      await expect(
        intercomRequest({ operation: 'op', method: 'GET', path: '/a' }),
      ).rejects.toBeInstanceOf(IntercomApiError)
    })

    it('never puts the token in the error or the telemetry', async () => {
      respondWith(errorResponse(401, 'unauthorized', 'Access Token Invalid'))

      const error = await rejectionOf(() =>
        intercomRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(
        JSON.stringify({ message: (error as Error).message, ...(error as object) }),
      ).not.toContain(TOKEN)
      expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(TOKEN)
    })
  })
})
