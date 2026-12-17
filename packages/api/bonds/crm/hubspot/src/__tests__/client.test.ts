/**
 * Tests for the HubSpot HTTP client: auth, URLs, error mapping and telemetry.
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
  HUBSPOT_DEFAULT_BASE_URL,
  HUBSPOT_TIMEOUT_MS,
  HubSpotApiError,
  hubspotRequest,
} from '../index.js'
import {
  callAt,
  errorResponse,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  TOKEN,
  useHubSpotTestEnv,
} from './helpers.js'

describe('hubspotRequest', () => {
  useHubSpotTestEnv()

  describe('request', () => {
    it('sends the bearer token, refuses redirects and sets a timeout signal', async () => {
      respondWith(jsonResponse(200, { ok: true }))

      await hubspotRequest({
        operation: 'getContact',
        method: 'GET',
        path: '/crm/v3/objects/contacts/51',
      })

      const call = callAt(0)
      expect(call.url.origin + call.path).toBe(
        `${HUBSPOT_DEFAULT_BASE_URL}/crm/v3/objects/contacts/51`,
      )
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
    })

    it('sends a JSON body with a JSON content type only when there is a body', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await hubspotRequest({ operation: 'op', method: 'GET', path: '/a' })
      await hubspotRequest({ operation: 'op', method: 'POST', path: '/b', body: { x: 1 } })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).headers.get('content-type')).toBe('application/json')
      expect(callAt(1).body).toEqual({ x: 1 })
    })

    it('encodes query parameters and leaves undefined ones out', async () => {
      respondWith(jsonResponse(200, {}))

      await hubspotRequest({
        operation: 'op',
        method: 'GET',
        path: '/a',
        query: { properties: 'email,firstname', after: undefined, q: 'a&b=c' },
      })

      expect(callAt(0).query).toEqual({ properties: 'email,firstname', q: 'a&b=c' })
    })

    it('honors HUBSPOT_BASE_URL and trims its trailing slashes', async () => {
      process.env.HUBSPOT_BASE_URL = 'http://127.0.0.1:4010/hubspot//'
      respondWith(jsonResponse(200, {}))

      await hubspotRequest({ operation: 'op', method: 'GET', path: '/crm/v3/objects/deals' })

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
        'http://127.0.0.1:4010/hubspot/crm/v3/objects/deals',
      )
    })

    it('reads the token and base URL on each call, not at import time', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await hubspotRequest({ operation: 'op', method: 'GET', path: '/a' })
      process.env.HUBSPOT_ACCESS_TOKEN = 'pat-na1-rotated'
      process.env.HUBSPOT_BASE_URL = 'https://proxy.example.com'
      await hubspotRequest({ operation: 'op', method: 'GET', path: '/a' })

      expect(callAt(1).headers.get('authorization')).toBe('Bearer pat-na1-rotated')
      expect(callAt(1).url.origin).toBe('https://proxy.example.com')
    })

    it('returns the status and parsed body of a 2xx response', async () => {
      respondWith(jsonResponse(201, { id: '51' }))

      await expect(
        hubspotRequest({ operation: 'op', method: 'POST', path: '/a', body: {} }),
      ).resolves.toEqual({ status: 201, body: { id: '51' } })
    })

    it('returns an empty body as undefined', async () => {
      respondWith(jsonResponse(204))

      await expect(
        hubspotRequest({ operation: 'op', method: 'DELETE', path: '/a' }),
      ).resolves.toEqual({
        status: 204,
        body: undefined,
      })
    })

    it('hands an accepted non-2xx status back instead of throwing', async () => {
      respondWith(errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'))

      const response = await hubspotRequest({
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
    it('throws the tagged config-missing error naming HUBSPOT_ACCESS_TOKEN without calling HubSpot', async () => {
      delete process.env.HUBSPOT_ACCESS_TOKEN

      const error = await rejectionOf(() =>
        hubspotRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('HUBSPOT_ACCESS_TOKEN')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats an empty token as missing', async () => {
      process.env.HUBSPOT_ACCESS_TOKEN = ''

      await expect(
        hubspotRequest({ operation: 'op', method: 'GET', path: '/a' }),
      ).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it('throws HubSpotApiError with status, category and correlation id, and tracks it', async () => {
      respondWith(
        errorResponse(429, 'RATE_LIMITS', 'You have reached your ten_secondly_rolling limit.'),
      )

      const error = await rejectionOf(() =>
        hubspotRequest({ operation: 'listDeals', method: 'GET', path: '/a' }),
      )

      expect(error).toBeInstanceOf(HubSpotApiError)
      expect(error).toMatchObject({
        name: 'HubSpotApiError',
        status: 429,
        category: 'RATE_LIMITS',
        correlationId: 'c0ffee00-1234-4567-89ab-cdef01234567',
        operation: 'listDeals',
      })
      expect((error as Error).message).toBe(
        'HubSpot API error 429 (RATE_LIMITS) during listDeals: You have reached your ten_secondly_rolling limit.',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'crm-hubspot',
        operation: 'listDeals',
        error: { name: 'HubSpotHttp429' },
        detail: 'RATE_LIMITS',
      })
    })

    it('is not tagged with statusCode or errorKey (the API answers its generic 500)', async () => {
      respondWith(errorResponse(400, 'VALIDATION_ERROR', 'Property values were not valid'))

      const error = await rejectionOf(() =>
        hubspotRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('keeps the start of a non-JSON error body and reports no category', async () => {
      respondWith(new Response('<html>502 Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(() =>
        hubspotRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({
        status: 502,
        category: undefined,
        body: '<html>502 Bad Gateway</html>',
      })
      expect((error as Error).message).toBe('HubSpot API error 502 during op')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'crm-hubspot',
        operation: 'op',
        error: { name: 'HubSpotHttp502' },
      })
    })

    it('throws a non-2xx status the call did not list in accept', async () => {
      respondWith(errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'))

      await expect(
        hubspotRequest({ operation: 'op', method: 'GET', path: '/a', accept: [409] }),
      ).rejects.toMatchObject({ status: 404, category: 'OBJECT_NOT_FOUND' })
    })

    it('throws HubSpotApiError for a network failure and tracks it', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() =>
        hubspotRequest({ operation: 'getDeal', method: 'GET', path: '/a' }),
      )

      expect(error).toBeInstanceOf(HubSpotApiError)
      expect(error).toMatchObject({ status: undefined, cause })
      expect((error as Error).message).toBe(
        'HubSpot getDeal request failed before a response arrived',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'crm-hubspot',
        operation: 'getDeal',
        error: { name: 'HubSpotNetworkError' },
      })
    })

    it('throws HubSpotApiError for a timeout and tracks it as one', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() =>
        hubspotRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect((error as Error).message).toBe(`HubSpot op timed out after ${HUBSPOT_TIMEOUT_MS} ms`)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'crm-hubspot',
        operation: 'op',
        error: { name: 'HubSpotTimeout' },
      })
    })

    it('throws when reading the response body fails', async () => {
      const broken = new Response('{}', { status: 200 })
      vi.spyOn(broken, 'text').mockRejectedValue(new TypeError('terminated'))
      respondWith(broken)

      await expect(
        hubspotRequest({ operation: 'op', method: 'GET', path: '/a' }),
      ).rejects.toBeInstanceOf(HubSpotApiError)
    })

    it('never puts the token in the error or the telemetry', async () => {
      respondWith(
        errorResponse(401, 'INVALID_AUTHENTICATION', 'Authentication credentials not found.'),
      )

      const error = await rejectionOf(() =>
        hubspotRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(
        JSON.stringify({ message: (error as Error).message, ...(error as object) }),
      ).not.toContain(TOKEN)
      expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(TOKEN)
    })
  })
})
