/**
 * Tests for the Klaviyo HTTP client: auth and revision headers, URLs, filter
 * escaping, error mapping, telemetry and secret registration.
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

import {
  emailMarketingKlaviyoSecretDefinitions,
  filterString,
  KLAVIYO_DEFAULT_BASE_URL,
  KLAVIYO_REVISION,
  KLAVIYO_TIMEOUT_MS,
  KlaviyoApiError,
  klaviyoRequest,
} from '../index.js'
import {
  API_KEY,
  API_ROOT,
  callAt,
  jsonResponse,
  klaviyoError,
  mockFetch,
  rejectionOf,
  respondWith,
  useKlaviyoTestEnv,
} from './helpers.js'

describe('klaviyoRequest', () => {
  useKlaviyoTestEnv()

  describe('request', () => {
    it('authenticates with Klaviyo-API-Key, pins the revision, refuses redirects and sets a timeout', async () => {
      respondWith(jsonResponse(200, { data: [] }))

      await klaviyoRequest({ operation: 'getContact', method: 'GET', path: '/profiles' })

      const call = callAt(0)
      expect(call.url.origin + call.path).toBe(`${API_ROOT}/profiles`)
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Klaviyo-API-Key ${API_KEY}`)
      expect(call.headers.get('revision')).toBe('2024-10-15')
      expect(KLAVIYO_REVISION).toBe('2024-10-15')
      expect(call.headers.get('accept')).toBe('application/vnd.api+json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
      expect(KLAVIYO_TIMEOUT_MS).toBe(15_000)
      expect(KLAVIYO_DEFAULT_BASE_URL).toBe(API_ROOT)
    })

    it('sends a JSON:API body with the JSON:API content type only when there is a body', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(202))

      await klaviyoRequest({ operation: 'op', method: 'GET', path: '/a' })
      await klaviyoRequest({ operation: 'op', method: 'POST', path: '/b', body: { data: {} } })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).headers.get('content-type')).toBe('application/vnd.api+json')
      expect(callAt(1).body).toEqual({ data: {} })
    })

    it('encodes query parameters and leaves undefined ones out', async () => {
      respondWith(jsonResponse(200, {}))

      await klaviyoRequest({
        operation: 'op',
        method: 'GET',
        path: '/profiles',
        query: {
          filter: 'equals(email,"a&b=c@example.com")',
          'additional-fields[profile]': 'subscriptions',
          'page[size]': undefined,
        },
      })

      expect(callAt(0).query).toEqual({
        filter: 'equals(email,"a&b=c@example.com")',
        'additional-fields[profile]': 'subscriptions',
      })
    })

    it('honors KLAVIYO_BASE_URL and trims trailing slashes', async () => {
      process.env.KLAVIYO_BASE_URL = 'http://127.0.0.1:4010/klaviyo/api//'
      respondWith(jsonResponse(200, {}))

      await klaviyoRequest({ operation: 'op', method: 'GET', path: '/profiles' })

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
        'http://127.0.0.1:4010/klaviyo/api/profiles',
      )
    })

    it('reads the key and base URL on each call, not at import time', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await klaviyoRequest({ operation: 'op', method: 'GET', path: '/a' })
      process.env.KLAVIYO_API_KEY = 'pk_rotated'
      process.env.KLAVIYO_BASE_URL = 'https://proxy.example.com/api'
      await klaviyoRequest({ operation: 'op', method: 'GET', path: '/a' })

      expect(callAt(0).url.origin).toBe('https://a.klaviyo.com')
      expect(callAt(1).headers.get('authorization')).toBe('Klaviyo-API-Key pk_rotated')
      expect(callAt(1).url.origin).toBe('https://proxy.example.com')
    })

    it('returns the status and parsed body of a 2xx response', async () => {
      respondWith(jsonResponse(201, { data: { id: 'x' } }))

      await expect(
        klaviyoRequest({ operation: 'op', method: 'POST', path: '/a', body: {} }),
      ).resolves.toEqual({ status: 201, body: { data: { id: 'x' } } })
    })

    it('returns an empty body (a 202 job) as undefined', async () => {
      respondWith(jsonResponse(202))

      await expect(
        klaviyoRequest({ operation: 'op', method: 'POST', path: '/a', body: {} }),
      ).resolves.toEqual({ status: 202, body: undefined })
    })

    it('hands an accepted non-2xx status back instead of throwing', async () => {
      respondWith(klaviyoError(404, 'not_found', 'Not found.', 'Profile not found.'))

      const response = await klaviyoRequest({
        operation: 'op',
        method: 'POST',
        path: '/a',
        body: {},
        accept: [404],
      })

      expect(response.status).toBe(404)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws a TypeError for a body JSON cannot carry, without reporting a network failure', async () => {
      const error = await rejectionOf(() =>
        klaviyoRequest({ operation: 'op', method: 'POST', path: '/a', body: { n: 1n } }),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect(error).not.toBeInstanceOf(KlaviyoApiError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('configuration errors', () => {
    it('throws the tagged config-missing error naming KLAVIYO_API_KEY without calling Klaviyo', async () => {
      delete process.env.KLAVIYO_API_KEY

      const error = await rejectionOf(() =>
        klaviyoRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('KLAVIYO_API_KEY')
      expect((error as Error).message).toContain('Klaviyo private API key')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats an empty key as missing', async () => {
      process.env.KLAVIYO_API_KEY = ''

      await expect(
        klaviyoRequest({ operation: 'op', method: 'GET', path: '/a' }),
      ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['a trailing line break', `${API_KEY}\n`],
      ['a space', 'pk_0123 4567'],
      ['a header injection', `${API_KEY}\r\nX-Evil: 1`],
      ['a non-ASCII character', `pk_0123${String.fromCodePoint(0xe9)}4567`],
    ])('refuses a key with %s as a tagged config error, never sending it', async (_case, key) => {
      process.env.KLAVIYO_API_KEY = key

      const error = await rejectionOf(() =>
        klaviyoRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('KLAVIYO_API_KEY contains spaces')
      expect((error as Error).message).not.toContain(key)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it('throws KlaviyoApiError with the JSON:API error fields and reports the class and code', async () => {
      respondWith(
        klaviyoError(400, 'invalid', 'Invalid input.', 'Invalid email address', {
          'Retry-After': 'ignored-not-a-number',
        }),
      )

      const error = await rejectionOf(() =>
        klaviyoRequest({ operation: 'upsertContact', method: 'POST', path: '/a', body: {} }),
      )

      expect(error).toBeInstanceOf(KlaviyoApiError)
      expect(error).toMatchObject({
        name: 'KlaviyoApiError',
        operation: 'upsertContact',
        status: 400,
        code: 'invalid',
        title: 'Invalid input.',
        detail: 'Invalid email address',
        errorId: 'e4eebb08-b055-4a6f-bb13-c8cb69c9eb94',
        retryAfter: undefined,
      })
      expect((error as Error).message).toBe(
        'Klaviyo API error 400 (Invalid input.) during upsertContact: Invalid email address',
      )
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'email-marketing-klaviyo',
        operation: 'upsertContact',
        error: { name: 'KlaviyoHttp400' },
        detail: 'invalid',
      })
    })

    it('is not tagged with statusCode / errorKey, so the API answers with its generic 500', async () => {
      respondWith(
        klaviyoError(401, 'not_authenticated', 'Authentication credentials were not provided.', ''),
      )

      const error = await rejectionOf(() =>
        klaviyoRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('keeps the start of a non-JSON error body and reports without a detail', async () => {
      respondWith(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(() =>
        klaviyoRequest({ operation: 'getContact', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({
        status: 502,
        code: undefined,
        title: undefined,
        body: '<html>Bad gateway</html>',
      })
      expect((error as Error).message).toBe('Klaviyo API error 502 during getContact')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'email-marketing-klaviyo',
        operation: 'getContact',
        error: { name: 'KlaviyoHttp502' },
      })
    })

    it('reads Retry-After on a 429 so callers can back off', async () => {
      respondWith(
        klaviyoError(
          429,
          'throttled',
          'Request was throttled.',
          'Expected available in 7 seconds.',
          {
            'Retry-After': '7',
          },
        ),
      )

      await expect(
        klaviyoRequest({ operation: 'addTags', method: 'PATCH', path: '/a', body: {} }),
      ).rejects.toMatchObject({ status: 429, code: 'throttled', retryAfter: 7 })
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'KlaviyoHttp429' },
        detail: 'throttled',
      })
    })

    it('wraps a network failure, keeping the cause', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() =>
        klaviyoRequest({ operation: 'getContact', method: 'GET', path: '/a' }),
      )

      expect(error).toBeInstanceOf(KlaviyoApiError)
      expect(error).toMatchObject({ status: undefined, operation: 'getContact', cause })
      expect((error as Error).message).toBe(
        'Klaviyo getContact request failed before a response arrived',
      )
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'KlaviyoNetworkError' },
      })
    })

    it('reports a timeout as its own class', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() =>
        klaviyoRequest({ operation: 'getContact', method: 'GET', path: '/a' }),
      )

      expect((error as Error).message).toBe(
        `Klaviyo getContact timed out after ${KLAVIYO_TIMEOUT_MS} ms`,
      )
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'KlaviyoTimeout' },
      })
    })
  })
})

describe('filterString', () => {
  it('double-quotes a plain value', () => {
    expect(filterString('ada@example.com')).toBe('"ada@example.com"')
  })

  it('escapes double quotes and backslashes so a value can never close the literal', () => {
    expect(filterString('a"),equals(id,"x')).toBe('"a\\"),equals(id,\\"x"')
    expect(filterString('a\\"b')).toBe('"a\\\\\\"b"')
    expect(filterString('trailing\\')).toBe('"trailing\\\\"')
  })

  it.each([
    ['a NUL', `a${String.fromCharCode(0)}b`],
    ['a line break', 'a\nb'],
    ['a DEL', `a${String.fromCharCode(0x7f)}b`],
  ])('refuses %s', (_case, value) => {
    expect(() => filterString(value)).toThrow(TypeError)
  })
})

describe('secret definitions', () => {
  it('registers every Klaviyo key at import time', () => {
    for (const key of ['KLAVIYO_API_KEY', 'KLAVIYO_LIST_ID', 'KLAVIYO_BASE_URL']) {
      expect(getSecretDefinition(key), key).toBeDefined()
    }
    expect(getSecretDefinition('KLAVIYO_API_KEY')?.required).toBe(true)
    expect(getSecretDefinition('KLAVIYO_LIST_ID')?.required).toBe(false)
    expect(getSecretDefinition('KLAVIYO_BASE_URL')?.required).toBe(false)
  })

  it('has a key pattern that accepts its own example and the test key, not a public key', () => {
    const definition = emailMarketingKlaviyoSecretDefinitions.find(
      (entry) => entry.key === 'KLAVIYO_API_KEY',
    )
    const pattern = new RegExp(definition?.pattern ?? '^$')

    expect(pattern.test(definition?.example ?? '')).toBe(true)
    expect(pattern.test(API_KEY)).toBe(true)
    expect(pattern.test('Y6nRLr')).toBe(false)
  })
})
