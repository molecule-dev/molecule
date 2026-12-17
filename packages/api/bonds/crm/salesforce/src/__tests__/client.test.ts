/**
 * Tests for the Salesforce HTTP client: configuration, URLs, auth headers,
 * error mapping and telemetry.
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
  SALESFORCE_DEFAULT_API_VERSION,
  SALESFORCE_TIMEOUT_MS,
  SalesforceApiError,
  salesforceRequest,
} from '../index.js'
import {
  callAt,
  INSTANCE,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  sfError,
  TOKEN,
  useSalesforceTestEnv,
} from './helpers.js'

const GET = { operation: 'getContact', method: 'GET', path: '/sobjects/Contact' } as const

describe('salesforceRequest', () => {
  useSalesforceTestEnv()

  describe('request', () => {
    it('calls the versioned REST root with the bearer token, refusing redirects', async () => {
      respondWith(jsonResponse(200, { ok: true }))

      const response = await salesforceRequest(GET)

      const call = callAt(0)
      expect(call.url.href).toBe(`${INSTANCE}/services/data/v62.0/sobjects/Contact`)
      expect(SALESFORCE_DEFAULT_API_VERSION).toBe('62.0')
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
      expect(response).toEqual({ status: 200, body: { ok: true } })
    })

    it('sends a JSON body with a JSON content type only when there is a body', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(201, {}))

      await salesforceRequest(GET)
      await salesforceRequest({ ...GET, method: 'POST', body: { LastName: 'x' } })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).headers.get('content-type')).toBe('application/json')
      expect(callAt(1).body).toEqual({ LastName: 'x' })
    })

    it('encodes query parameters and leaves undefined ones out', async () => {
      respondWith(jsonResponse(200, {}))

      await salesforceRequest({
        ...GET,
        path: '/query',
        query: { q: "SELECT Id FROM Contact WHERE Email = 'a&b=c'", skip: undefined },
      })

      expect(callAt(0).query).toEqual({ q: "SELECT Id FROM Contact WHERE Email = 'a&b=c'" })
    })

    it('trims a trailing slash from the instance URL', async () => {
      process.env.SALESFORCE_INSTANCE_URL = `${INSTANCE}/`
      respondWith(jsonResponse(200, {}))

      await salesforceRequest(GET)

      expect(callAt(0).url.href).toBe(`${INSTANCE}/services/data/v62.0/sobjects/Contact`)
    })

    it('honors SALESFORCE_API_VERSION written with or without the v', async () => {
      process.env.SALESFORCE_API_VERSION = 'v61.0'
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))
      await salesforceRequest(GET)
      process.env.SALESFORCE_API_VERSION = '63.0'
      await salesforceRequest(GET)

      expect(callAt(0).url.pathname).toBe('/services/data/v61.0/sobjects/Contact')
      expect(callAt(1).url.pathname).toBe('/services/data/v63.0/sobjects/Contact')
    })

    it('lets SALESFORCE_BASE_URL (with a path prefix) replace the instance URL', async () => {
      process.env.SALESFORCE_BASE_URL = 'https://egress.internal/salesforce/'
      respondWith(jsonResponse(200, {}))

      await salesforceRequest(GET)

      expect(callAt(0).url.href).toBe(
        'https://egress.internal/salesforce/services/data/v62.0/sobjects/Contact',
      )
    })

    it('allows plain http only for a loopback test double', async () => {
      process.env.SALESFORCE_INSTANCE_URL = 'http://localhost:4010'
      respondWith(jsonResponse(200, {}))

      await salesforceRequest(GET)

      expect(callAt(0).url.href).toBe('http://localhost:4010/services/data/v62.0/sobjects/Contact')
    })

    it('reads the environment on every call, not at import time', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))
      await salesforceRequest(GET)
      process.env.SALESFORCE_ACCESS_TOKEN = 'rotated-token'
      process.env.SALESFORCE_INSTANCE_URL = 'https://other.my.salesforce.com'
      await salesforceRequest(GET)

      expect(callAt(1).headers.get('authorization')).toBe('Bearer rotated-token')
      expect(callAt(1).url.origin).toBe('https://other.my.salesforce.com')
    })
  })

  describe('configuration errors', () => {
    it('throws a tagged config-missing error naming SALESFORCE_INSTANCE_URL', async () => {
      delete process.env.SALESFORCE_INSTANCE_URL

      const error = await rejectionOf(() => salesforceRequest(GET))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(
        /SALESFORCE_INSTANCE_URL is not set — CRM is disabled/,
      )
      expect((error as Error).message).toMatch(/My Domain/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a tagged config-missing error naming SALESFORCE_ACCESS_TOKEN', async () => {
      delete process.env.SALESFORCE_ACCESS_TOKEN

      const error = await rejectionOf(() => salesforceRequest(GET))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(/^SALESFORCE_ACCESS_TOKEN is not set/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('names the missing half of a client-credentials pair', async () => {
      delete process.env.SALESFORCE_ACCESS_TOKEN
      process.env.SALESFORCE_CLIENT_ID = 'id'
      await expect(salesforceRequest(GET)).rejects.toThrow(/^SALESFORCE_CLIENT_SECRET is not set/)

      delete process.env.SALESFORCE_CLIENT_ID
      process.env.SALESFORCE_CLIENT_SECRET = 'secret'
      await expect(salesforceRequest(GET)).rejects.toThrow(/^SALESFORCE_CLIENT_ID is not set/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['a non-https URL', 'http://acme.my.salesforce.com', /must use https:\/\//],
      ['a relative URL', 'acme.my.salesforce.com', /must be an absolute URL/],
      ['a URL with a path', `${INSTANCE}/lightning/page/home`, /bare My Domain URL/],
      ['a URL with a query', `${INSTANCE}/?x=1`, /query string/],
      ['a URL with credentials', 'https://' + 'user:pw' + '@acme.my.salesforce.com', /credentials/],
    ])('refuses %s as SALESFORCE_INSTANCE_URL before any request', async (_label, url, message) => {
      process.env.SALESFORCE_INSTANCE_URL = url

      const error = await rejectionOf(() => salesforceRequest(GET))

      expect((error as Error).message).toMatch(message)
      expect((error as Error).message).toMatch(/^SALESFORCE_INSTANCE_URL/)
      expect(error).not.toHaveProperty('statusCode')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses a non-https SALESFORCE_BASE_URL', async () => {
      process.env.SALESFORCE_BASE_URL = 'http://egress.internal'
      await expect(salesforceRequest(GET)).rejects.toThrow(/^SALESFORCE_BASE_URL must use https/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each(['62', '62.1', 'latest', 'v6.0'])(
      'refuses SALESFORCE_API_VERSION=%s',
      async (version) => {
        process.env.SALESFORCE_API_VERSION = version
        await expect(salesforceRequest(GET)).rejects.toThrow(
          /SALESFORCE_API_VERSION must be a version such as 62.0/,
        )
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )
  })

  describe('errors', () => {
    it('throws SalesforceApiError with the status, error code and fields of an error body', async () => {
      respondWith(sfError(400, 'INVALID_FIELD', "No such column 'Foo__c' on sobject", ['Foo__c']))

      const error = await rejectionOf(() => salesforceRequest(GET))

      expect(error).toBeInstanceOf(SalesforceApiError)
      expect(error).toMatchObject({
        name: 'SalesforceApiError',
        status: 400,
        errorCode: 'INVALID_FIELD',
        fields: ['Foo__c'],
        operation: 'getContact',
      })
      expect((error as Error).message).toBe(
        "Salesforce API error 400 (INVALID_FIELD) during getContact: No such column 'Foo__c' on sobject",
      )
    })

    it('is never tagged with statusCode / errorKey, so the API answers a generic 500', async () => {
      respondWith(sfError(404, 'NOT_FOUND', 'The requested resource does not exist'))

      const error = await rejectionOf(() => salesforceRequest(GET))

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('reports the failure class to telemetry without the token or the body', async () => {
      respondWith(sfError(403, 'REQUEST_LIMIT_EXCEEDED', 'TotalRequests Limit exceeded.'))

      await rejectionOf(() => salesforceRequest(GET))

      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'crm-salesforce',
        operation: 'getContact',
        error: { name: 'SalesforceHttp403' },
        detail: 'REQUEST_LIMIT_EXCEEDED',
      })
      expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(TOKEN)
    })

    it('keeps the start of a non-JSON error body', async () => {
      respondWith(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(() => salesforceRequest(GET))

      expect(error).toMatchObject({
        status: 502,
        errorCode: undefined,
        body: '<html>Bad gateway</html>',
      })
      expect((error as Error).message).toBe('Salesforce API error 502 during getContact')
    })

    it('reads an error code from a collection-style error (statusCode)', async () => {
      respondWith(
        jsonResponse(400, [{ statusCode: 'MALFORMED_ID', message: 'bad id', fields: [] }]),
      )

      await expect(salesforceRequest(GET)).rejects.toMatchObject({ errorCode: 'MALFORMED_ID' })
    })

    it('hands accepted non-2xx statuses back instead of throwing', async () => {
      respondWith(sfError(404, 'NOT_FOUND', 'gone'))

      const response = await salesforceRequest({ ...GET, accept: [404] })

      expect(response.status).toBe(404)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('wraps a network failure', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      const error = await rejectionOf(() => salesforceRequest(GET))

      expect(error).toBeInstanceOf(SalesforceApiError)
      expect(error).toMatchObject({ status: undefined, operation: 'getContact' })
      expect((error as Error).message).toBe(
        'Salesforce getContact request failed before a response arrived',
      )
      expect((error as Error).cause).toBeInstanceOf(TypeError)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'SalesforceNetworkError' } }),
      )
    })

    it('wraps a timeout', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))

      const error = await rejectionOf(() => salesforceRequest(GET))

      expect((error as Error).message).toBe(
        `Salesforce getContact timed out after ${SALESFORCE_TIMEOUT_MS} ms`,
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'SalesforceTimeout' } }),
      )
    })

    it('does not retry a 401 for a static access token', async () => {
      respondWith(sfError(401, 'INVALID_SESSION_ID', 'Session expired or invalid'))

      await expect(salesforceRequest(GET)).rejects.toMatchObject({
        status: 401,
        errorCode: 'INVALID_SESSION_ID',
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })
})
