/**
 * Tests for the Loops HTTP client: auth, URLs, error mapping, telemetry and
 * secret registration.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import { getSecretDefinition } from '@molecule/api-secrets'

import { LOOPS_DEFAULT_BASE_URL, LOOPS_TIMEOUT_MS, LoopsApiError, loopsRequest } from '../index.js'
import {
  API_KEY,
  API_ROOT,
  callAt,
  jsonResponse,
  loopsError,
  mockFetch,
  rejectionOf,
  respondWith,
  useLoopsTestEnv,
} from './helpers.js'

describe('loopsRequest', () => {
  useLoopsTestEnv()

  describe('request', () => {
    it('sends the bearer key, refuses redirects and sets a timeout signal', async () => {
      respondWith(jsonResponse(200, []))

      await loopsRequest({ operation: 'getContact', method: 'GET', path: '/contacts/find' })

      const call = callAt(0)
      expect(LOOPS_DEFAULT_BASE_URL).toBe(API_ROOT)
      expect(call.url.origin + call.path).toBe(`${API_ROOT}/contacts/find`)
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Bearer ${API_KEY}`)
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
      expect(LOOPS_TIMEOUT_MS).toBe(15_000)
    })

    it('sends a JSON body with a JSON content type only when there is a body', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await loopsRequest({ operation: 'op', method: 'GET', path: '/a' })
      await loopsRequest({ operation: 'op', method: 'PUT', path: '/b', body: { x: 1 } })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).headers.get('content-type')).toBe('application/json')
      expect(callAt(1).body).toEqual({ x: 1 })
    })

    it('sends extra headers, which can never replace the authorization', async () => {
      respondWith(jsonResponse(200, {}))

      await loopsRequest({
        operation: 'op',
        method: 'POST',
        path: '/events/send',
        body: {},
        headers: { 'Idempotency-Key': 'key-1', Authorization: 'Bearer stolen' },
      })

      expect(callAt(0).headers.get('idempotency-key')).toBe('key-1')
      expect(callAt(0).headers.get('authorization')).toBe(`Bearer ${API_KEY}`)
    })

    it('encodes query parameters (a + in an email included) and leaves undefined ones out', async () => {
      respondWith(jsonResponse(200, []))

      await loopsRequest({
        operation: 'op',
        method: 'GET',
        path: '/contacts/find',
        query: { email: 'ada+news@example.com', userId: undefined },
      })

      expect(callAt(0).url.search).toBe('?email=ada%2Bnews%40example.com')
      expect(callAt(0).query).toEqual({ email: 'ada+news@example.com' })
    })

    it('honors LOOPS_BASE_URL and trims its trailing slashes', async () => {
      process.env.LOOPS_BASE_URL = 'http://127.0.0.1:4010/loops/api/v1//'
      respondWith(jsonResponse(200, []))

      await loopsRequest({ operation: 'op', method: 'GET', path: '/contacts/find' })

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
        'http://127.0.0.1:4010/loops/api/v1/contacts/find',
      )
    })

    it('reads the key and base URL on each call, not at import time', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await loopsRequest({ operation: 'op', method: 'GET', path: '/a' })
      process.env.LOOPS_API_KEY = 'rotated-key'
      process.env.LOOPS_BASE_URL = 'https://proxy.example.com/api/v1'
      await loopsRequest({ operation: 'op', method: 'GET', path: '/a' })

      expect(callAt(1).headers.get('authorization')).toBe('Bearer rotated-key')
      expect(callAt(1).url.origin).toBe('https://proxy.example.com')
    })

    it('returns the status and parsed body of a 2xx response, and undefined for an empty one', async () => {
      respondWith(jsonResponse(200, { success: true, id: 'x' }), jsonResponse(204))

      await expect(
        loopsRequest({ operation: 'op', method: 'PUT', path: '/a', body: {} }),
      ).resolves.toEqual({ status: 200, body: { success: true, id: 'x' } })
      await expect(loopsRequest({ operation: 'op', method: 'GET', path: '/a' })).resolves.toEqual({
        status: 204,
        body: undefined,
      })
    })

    it('hands an accepted non-2xx status back instead of throwing', async () => {
      respondWith(loopsError(404, 'Contact not found.'))

      const response = await loopsRequest({
        operation: 'op',
        method: 'POST',
        path: '/contacts/delete',
        body: {},
        accept: [404],
      })

      expect(response).toEqual({
        status: 404,
        body: { success: false, message: 'Contact not found.' },
      })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('missing key', () => {
    it('throws the tagged config-missing error naming LOOPS_API_KEY without calling Loops', async () => {
      delete process.env.LOOPS_API_KEY

      const error = await rejectionOf(() =>
        loopsRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('LOOPS_API_KEY')
      expect((error as Error).message).toContain('Loops → Settings → API')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats an empty key as missing', async () => {
      process.env.LOOPS_API_KEY = ''

      await expect(
        loopsRequest({ operation: 'op', method: 'GET', path: '/a' }),
      ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
    })
  })

  describe('failures', () => {
    it("throws LoopsApiError with Loops' message and reports only the class", async () => {
      respondWith(loopsError(400, 'Invalid email address.'))

      const error = await rejectionOf(() =>
        loopsRequest({ operation: 'upsertContact', method: 'PUT', path: '/a', body: {} }),
      )

      expect(error).toBeInstanceOf(LoopsApiError)
      expect(error).toMatchObject({
        name: 'LoopsApiError',
        operation: 'upsertContact',
        status: 400,
        loopsMessage: 'Invalid email address.',
        body: { success: false, message: 'Invalid email address.' },
      })
      expect((error as Error).message).toBe(
        'Loops API error 400 during upsertContact: Invalid email address.',
      )
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'email-marketing-loops',
        operation: 'upsertContact',
        error: { name: 'LoopsHttp400' },
      })
    })

    it('is not tagged with statusCode / errorKey, so the API answers with its generic 500', async () => {
      respondWith(loopsError(401, 'Invalid API key.'))

      const error = await rejectionOf(() =>
        loopsRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('keeps the start of a non-JSON error body', async () => {
      respondWith(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(() =>
        loopsRequest({ operation: 'getContact', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({
        status: 502,
        loopsMessage: undefined,
        body: '<html>Bad gateway</html>',
      })
      expect((error as Error).message).toBe('Loops API error 502 during getContact')
    })

    it('reports a 429 as its own class so callers can back off', async () => {
      respondWith(loopsError(429, 'Rate limit exceeded.'))

      await expect(
        loopsRequest({ operation: 'sendEvent', method: 'POST', path: '/a', body: {} }),
      ).rejects.toMatchObject({ status: 429 })
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'LoopsHttp429' },
      })
    })

    it('wraps a network failure, keeping the cause', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() =>
        loopsRequest({ operation: 'getContact', method: 'GET', path: '/a' }),
      )

      expect(error).toBeInstanceOf(LoopsApiError)
      expect(error).toMatchObject({ status: undefined, operation: 'getContact', cause })
      expect((error as Error).message).toBe(
        'Loops getContact request failed before a response arrived',
      )
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'LoopsNetworkError' },
      })
    })

    it('reports a timeout as its own class', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() =>
        loopsRequest({ operation: 'getContact', method: 'GET', path: '/a' }),
      )

      expect((error as Error).message).toBe(
        `Loops getContact timed out after ${LOOPS_TIMEOUT_MS} ms`,
      )
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'LoopsTimeout' },
      })
    })
  })
})

describe('secret definitions', () => {
  it('registers the Loops keys at import time', () => {
    expect(getSecretDefinition('LOOPS_API_KEY')?.required).toBe(true)
    expect(getSecretDefinition('LOOPS_BASE_URL')?.required).toBe(false)
  })
})
