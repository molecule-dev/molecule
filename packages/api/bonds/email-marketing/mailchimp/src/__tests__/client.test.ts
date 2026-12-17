/**
 * Tests for the Mailchimp HTTP client: auth, datacenter, URLs, error mapping,
 * telemetry and secret registration.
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
  emailMarketingMailchimpSecretDefinitions,
  MAILCHIMP_TIMEOUT_MS,
  MailchimpApiError,
  mailchimpRequest,
  subscriberHash,
} from '../index.js'
import {
  ADA,
  ADA_HASH,
  API_KEY,
  API_ROOT,
  callAt,
  jsonResponse,
  mockFetch,
  problem,
  rejectionOf,
  respondWith,
  useMailchimpTestEnv,
} from './helpers.js'

describe('mailchimpRequest', () => {
  useMailchimpTestEnv()

  describe('request', () => {
    it('authenticates with HTTP Basic anystring:<key>, refuses redirects and sets a timeout', async () => {
      respondWith(jsonResponse(200, { ok: true }))

      await mailchimpRequest({ operation: 'getContact', method: 'GET', path: '/lists/abc' })

      const call = callAt(0)
      expect(call.url.origin + call.path).toBe(`${API_ROOT}/lists/abc`)
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Basic ${btoa(`anystring:${API_KEY}`)}`)
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
      expect(MAILCHIMP_TIMEOUT_MS).toBe(15_000)
    })

    it('takes the datacenter from the key suffix', async () => {
      process.env.MAILCHIMP_API_KEY = 'ffffffffffffffffffffffffffffffff' + '-us6'
      respondWith(jsonResponse(200, {}))

      await mailchimpRequest({ operation: 'op', method: 'GET', path: '/lists' })

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe('https://us6.api.mailchimp.com/3.0/lists')
    })

    it('sends a JSON body with a JSON content type only when there is a body', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await mailchimpRequest({ operation: 'op', method: 'GET', path: '/a' })
      await mailchimpRequest({ operation: 'op', method: 'PUT', path: '/b', body: { x: 1 } })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).headers.get('content-type')).toBe('application/json')
      expect(callAt(1).body).toEqual({ x: 1 })
    })

    it('encodes query parameters and leaves undefined ones out', async () => {
      respondWith(jsonResponse(200, {}))

      await mailchimpRequest({
        operation: 'op',
        method: 'GET',
        path: '/a',
        query: { fields: 'id,email_address', offset: undefined, q: 'a&b=c' },
      })

      expect(callAt(0).query).toEqual({ fields: 'id,email_address', q: 'a&b=c' })
    })

    it('honors MAILCHIMP_BASE_URL, trims trailing slashes and needs no datacenter then', async () => {
      process.env.MAILCHIMP_BASE_URL = 'http://127.0.0.1:4010/mailchimp/3.0//'
      process.env.MAILCHIMP_API_KEY = 'test-key-without-datacenter-'
      respondWith(jsonResponse(200, {}))

      await mailchimpRequest({ operation: 'op', method: 'GET', path: '/lists/abc' })

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
        'http://127.0.0.1:4010/mailchimp/3.0/lists/abc',
      )
    })

    it('reads the key and base URL on each call, not at import time', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await mailchimpRequest({ operation: 'op', method: 'GET', path: '/a' })
      process.env.MAILCHIMP_API_KEY = 'rotated-us3'
      process.env.MAILCHIMP_BASE_URL = 'https://proxy.example.com/3.0'
      await mailchimpRequest({ operation: 'op', method: 'GET', path: '/a' })

      expect(callAt(0).url.origin).toBe('https://us21.api.mailchimp.com')
      expect(callAt(1).headers.get('authorization')).toBe(`Basic ${btoa('anystring:rotated-us3')}`)
      expect(callAt(1).url.origin).toBe('https://proxy.example.com')
    })

    it('returns the status and parsed body of a 2xx response', async () => {
      respondWith(jsonResponse(200, { id: ADA_HASH }))

      await expect(
        mailchimpRequest({ operation: 'op', method: 'PUT', path: '/a', body: {} }),
      ).resolves.toEqual({ status: 200, body: { id: ADA_HASH } })
    })

    it('returns an empty body as undefined', async () => {
      respondWith(jsonResponse(204))

      await expect(
        mailchimpRequest({ operation: 'op', method: 'DELETE', path: '/a' }),
      ).resolves.toEqual({ status: 204, body: undefined })
    })

    it('hands an accepted non-2xx status back instead of throwing', async () => {
      respondWith(problem(404, 'Resource Not Found', 'The requested resource could not be found.'))

      const response = await mailchimpRequest({
        operation: 'op',
        method: 'GET',
        path: '/a',
        accept: [404],
      })

      expect(response.status).toBe(404)
      expect(response.body).toMatchObject({ title: 'Resource Not Found' })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('configuration errors', () => {
    it('throws the tagged config-missing error naming MAILCHIMP_API_KEY without calling Mailchimp', async () => {
      delete process.env.MAILCHIMP_API_KEY

      const error = await rejectionOf(() =>
        mailchimpRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('MAILCHIMP_API_KEY')
      expect((error as Error).message).toContain('Mailchimp Marketing API key')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats an empty key as missing', async () => {
      process.env.MAILCHIMP_API_KEY = ''

      await expect(
        mailchimpRequest({ operation: 'op', method: 'GET', path: '/a' }),
      ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['no dash', '0123456789abcdef0123456789abcdef'],
      ['an empty suffix', '0123456789abcdef0123456789abcdef-'],
      ['a suffix without digits', '0123456789abcdef0123456789abcdef-us'],
      ['a host in the suffix', '0123456789abcdef0123456789abcdef' + '-us21.evil.example'],
      ['a path in the suffix', '0123456789abcdef0123456789abcdef' + '-us21/x'],
      ['userinfo in the suffix', '0123456789abcdef0123456789abcdef-evil.example@us21'],
    ])(
      'refuses a key with %s as a tagged config error, never building a URL from it',
      async (_case, key) => {
        process.env.MAILCHIMP_API_KEY = key

        const error = await rejectionOf(() =>
          mailchimpRequest({ operation: 'op', method: 'GET', path: '/a' }),
        )

        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect((error as Error).message).toContain('datacenter suffix')
        expect((error as Error).message).not.toContain(key)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )
  })

  describe('failures', () => {
    it('throws MailchimpApiError with the problem fields and reports the class', async () => {
      respondWith(
        problem(400, 'Invalid Resource', 'Your merge fields were invalid. Please enter a value'),
      )

      const error = await rejectionOf(() =>
        mailchimpRequest({ operation: 'upsertContact', method: 'PUT', path: '/a', body: {} }),
      )

      expect(error).toBeInstanceOf(MailchimpApiError)
      expect(error).toMatchObject({
        name: 'MailchimpApiError',
        operation: 'upsertContact',
        status: 400,
        title: 'Invalid Resource',
        detail: 'Your merge fields were invalid. Please enter a value',
        instance: '2f1c5a9e-0000-4000-8000-000000000001',
      })
      expect((error as Error).message).toBe(
        'Mailchimp API error 400 (Invalid Resource) during upsertContact: ' +
          'Your merge fields were invalid. Please enter a value',
      )
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'email-marketing-mailchimp',
        operation: 'upsertContact',
        error: { name: 'MailchimpHttp400' },
        detail: 'Invalid Resource',
      })
    })

    it('is not tagged with statusCode / errorKey, so the API answers with its generic 500', async () => {
      respondWith(problem(401, 'API Key Invalid', 'Your API key may be invalid.'))

      const error = await rejectionOf(() =>
        mailchimpRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('keeps the start of a non-JSON error body and reports without a detail', async () => {
      respondWith(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(() =>
        mailchimpRequest({ operation: 'getContact', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({
        status: 502,
        title: undefined,
        body: '<html>Bad gateway</html>',
      })
      expect((error as Error).message).toBe('Mailchimp API error 502 during getContact')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'email-marketing-mailchimp',
        operation: 'getContact',
        error: { name: 'MailchimpHttp502' },
      })
    })

    it('reports a 429 as its own class so callers can back off', async () => {
      respondWith(problem(429, 'Too Many Requests', 'You have exceeded the limit.'))

      await expect(
        mailchimpRequest({ operation: 'addTags', method: 'POST', path: '/a', body: {} }),
      ).rejects.toMatchObject({ status: 429 })
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'MailchimpHttp429' },
      })
    })

    it('wraps a network failure, keeping the cause', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() =>
        mailchimpRequest({ operation: 'getContact', method: 'GET', path: '/a' }),
      )

      expect(error).toBeInstanceOf(MailchimpApiError)
      expect(error).toMatchObject({ status: undefined, operation: 'getContact', cause })
      expect((error as Error).message).toBe(
        'Mailchimp getContact request failed before a response arrived',
      )
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'MailchimpNetworkError' },
      })
    })

    it('reports a timeout as its own class', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() =>
        mailchimpRequest({ operation: 'getContact', method: 'GET', path: '/a' }),
      )

      expect((error as Error).message).toBe(
        `Mailchimp getContact timed out after ${MAILCHIMP_TIMEOUT_MS} ms`,
      )
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'MailchimpTimeout' },
      })
    })
  })
})

describe('subscriberHash', () => {
  it('is the MD5 of the trimmed, lower-cased email', () => {
    expect(subscriberHash(ADA)).toBe(ADA_HASH)
    expect(subscriberHash('  Ada@Example.COM ')).toBe(ADA_HASH)
  })
})

describe('secret definitions', () => {
  it('registers every Mailchimp key at import time', () => {
    for (const key of ['MAILCHIMP_API_KEY', 'MAILCHIMP_LIST_ID', 'MAILCHIMP_BASE_URL']) {
      expect(getSecretDefinition(key), key).toBeDefined()
    }
    expect(getSecretDefinition('MAILCHIMP_API_KEY')?.required).toBe(true)
    expect(getSecretDefinition('MAILCHIMP_LIST_ID')?.required).toBe(true)
    expect(getSecretDefinition('MAILCHIMP_BASE_URL')?.required).toBe(false)
  })

  it('has a key pattern that accepts valid datacenter-suffixed keys and rejects bare hashes', () => {
    const definition = emailMarketingMailchimpSecretDefinitions.find(
      (entry) => entry.key === 'MAILCHIMP_API_KEY',
    )
    const pattern = new RegExp(definition?.pattern ?? '^$')

    expect(definition?.example).toBe('<32-hex-chars>-us21')
    expect(pattern.test(API_KEY)).toBe(true)
    expect(pattern.test('0123456789abcdef0123456789abcdef')).toBe(false)
    expect(pattern.test('not-a-hex-key-us21')).toBe(false)
  })
})
