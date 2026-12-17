/**
 * Tests for the Xero HTTP client: auth, tenant, URLs, error mapping and telemetry.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { XERO_DEFAULT_BASE_URL, XERO_TIMEOUT_MS, XeroApiError, xeroRequest } from '../index.js'
import {
  callAt,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  TENANT_ID,
  TOKEN,
  useXeroTestEnv,
  validationResponse,
} from './helpers.js'

const OTHER_TENANT = '0e9d8c7b-6a5f-4e3d-8c1b-a09f8e7d6c5b'

describe('xeroRequest', () => {
  useXeroTestEnv()

  describe('request', () => {
    it('sends the bearer token, tenant id and JSON accept header, refuses redirects and sets a timeout', async () => {
      respondWith(jsonResponse(200, { Accounts: [] }))

      await xeroRequest({ operation: 'listAccounts', method: 'GET', path: '/Accounts' })

      const call = callAt(0)
      expect(String(call.url)).toBe(`${XERO_DEFAULT_BASE_URL}/Accounts`)
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
      expect(call.headers.get('xero-tenant-id')).toBe(TENANT_ID)
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
    })

    it('sends a JSON body with a JSON content type only when there is a body', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await xeroRequest({ operation: 'op', method: 'GET', path: '/a' })
      await xeroRequest({ operation: 'op', method: 'PUT', path: '/b', body: { x: 1 } })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).headers.get('content-type')).toBe('application/json')
      expect(callAt(1).body).toEqual({ x: 1 })
    })

    it('encodes query parameters and leaves undefined ones out', async () => {
      respondWith(jsonResponse(200, {}))

      await xeroRequest({
        operation: 'op',
        method: 'GET',
        path: '/Contacts',
        query: { searchTerm: 'A&B "Ltd"', page: '1', Statuses: undefined },
      })

      expect(callAt(0).query).toEqual({ searchTerm: 'A&B "Ltd"', page: '1' })
    })

    it('honors XERO_BASE_URL and trims its trailing slashes', async () => {
      process.env.XERO_BASE_URL = 'http://127.0.0.1:4010/xero/api.xro/2.0//'
      respondWith(jsonResponse(200, {}))

      await xeroRequest({ operation: 'op', method: 'GET', path: '/Invoices' })

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
        'http://127.0.0.1:4010/xero/api.xro/2.0/Invoices',
      )
    })

    it('reads the token, tenant id and base URL on each call, not at import time', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await xeroRequest({ operation: 'op', method: 'GET', path: '/a' })
      process.env.XERO_ACCESS_TOKEN = 'refreshed-token'
      process.env.XERO_TENANT_ID = OTHER_TENANT
      process.env.XERO_BASE_URL = 'https://proxy.example.com/api.xro/2.0'
      await xeroRequest({ operation: 'op', method: 'GET', path: '/a' })

      expect(callAt(1).headers.get('authorization')).toBe('Bearer refreshed-token')
      expect(callAt(1).headers.get('xero-tenant-id')).toBe(OTHER_TENANT)
      expect(callAt(1).url.origin).toBe('https://proxy.example.com')
    })

    it('returns the status, parsed body and headers of a 2xx response', async () => {
      respondWith(jsonResponse(200, { Invoices: [] }, { 'X-Rate-Limit-Remaining': '59' }))

      const response = await xeroRequest({ operation: 'op', method: 'GET', path: '/a' })

      expect(response.status).toBe(200)
      expect(response.body).toEqual({ Invoices: [] })
      expect(response.headers.get('x-rate-limit-remaining')).toBe('59')
    })

    it('returns an empty body as undefined', async () => {
      respondWith(jsonResponse(200))

      const response = await xeroRequest({ operation: 'op', method: 'GET', path: '/a' })

      expect(response.body).toBeUndefined()
    })

    it('hands an accepted non-2xx status back instead of throwing, without telemetry', async () => {
      respondWith(new Response('The resource you are looking for cannot be found', { status: 404 }))

      const response = await xeroRequest({
        operation: 'op',
        method: 'GET',
        path: '/a',
        accept: [404],
      })

      expect(response.status).toBe(404)
      expect(response.body).toBeUndefined()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('credentials', () => {
    it('uses a fixed token and tenant id over the environment', async () => {
      respondWith(jsonResponse(200, {}))

      await xeroRequest(
        { operation: 'op', method: 'GET', path: '/a' },
        { accessToken: 'option-token', tenantId: OTHER_TENANT },
      )

      expect(callAt(0).headers.get('authorization')).toBe('Bearer option-token')
      expect(callAt(0).headers.get('xero-tenant-id')).toBe(OTHER_TENANT)
    })

    it('asks a token function for the current token on every call', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))
      const tokens = ['first-token', 'second-token']
      const accessToken = vi.fn(async () => tokens.shift() ?? '')

      await xeroRequest({ operation: 'op', method: 'GET', path: '/a' }, { accessToken })
      await xeroRequest({ operation: 'op', method: 'GET', path: '/a' }, { accessToken })

      expect(accessToken).toHaveBeenCalledTimes(2)
      expect(callAt(0).headers.get('authorization')).toBe('Bearer first-token')
      expect(callAt(1).headers.get('authorization')).toBe('Bearer second-token')
    })

    it('rejects a token function that returns no token, without calling Xero', async () => {
      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'op', method: 'GET', path: '/a' }, { accessToken: () => '' }),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(/must return the current Xero access token/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws the tagged config-missing error naming XERO_ACCESS_TOKEN without calling Xero', async () => {
      delete process.env.XERO_ACCESS_TOKEN

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(/XERO_ACCESS_TOKEN/)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws the tagged config-missing error naming XERO_TENANT_ID without calling Xero', async () => {
      delete process.env.XERO_TENANT_ID

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(/XERO_TENANT_ID/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses a tenant id that is not a GUID, naming where the real one comes from', async () => {
      process.env.XERO_TENANT_ID = 'Demo Company (US)'

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect((error as Error).message).toMatch(
        /XERO_TENANT_ID must be .*api\.xero\.com\/connections/,
      )
      expect(error).not.toHaveProperty('statusCode')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it('throws XeroApiError with Xero validation messages and reports the class', async () => {
      respondWith(
        validationResponse(
          "Account code '999' is not a valid code for this document.",
          'Email address must be valid.',
        ),
      )

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'createInvoice', method: 'PUT', path: '/Invoices', body: {} }),
      )

      expect(error).toBeInstanceOf(XeroApiError)
      expect(error).toMatchObject({
        name: 'XeroApiError',
        status: 400,
        type: 'ValidationException',
        operation: 'createInvoice',
        validationErrors: [
          "Account code '999' is not a valid code for this document.",
          'Email address must be valid.',
        ],
      })
      expect((error as Error).message).toBe(
        "Xero API error 400 (ValidationException) during createInvoice: Account code '999' is not a valid code for this document.; Email address must be valid.",
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'accounting-xero',
        operation: 'createInvoice',
        error: { name: 'XeroHttp400' },
        detail: 'ValidationException',
      })
    })

    it('collects validation messages nested under line items, once each', async () => {
      respondWith(
        jsonResponse(400, {
          Type: 'ValidationException',
          Elements: [
            {
              ValidationErrors: [{ Message: 'Invoice not of valid status for creation' }],
              LineItems: [
                { ValidationErrors: [{ Message: 'Description needs to be at least 1 char long' }] },
                { ValidationErrors: [{ Message: 'Description needs to be at least 1 char long' }] },
              ],
            },
          ],
        }),
      )

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'createInvoice', method: 'PUT', path: '/Invoices' }),
      )

      expect((error as XeroApiError).validationErrors).toEqual([
        'Invoice not of valid status for creation',
        'Description needs to be at least 1 char long',
      ])
    })

    it('explains an expired token on 401', async () => {
      respondWith(
        jsonResponse(401, {
          Type: null,
          Title: 'Unauthorized',
          Status: 401,
          Detail: 'TokenExpired: token expired at 12/17/2026 15:30:00',
        }),
      )

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'listAccounts', method: 'GET', path: '/Accounts' }),
      )

      expect(error).toMatchObject({ status: 401, type: 'Unauthorized' })
      expect((error as Error).message).toMatch(
        /^Xero API error 401 \(Unauthorized\) during listAccounts: TokenExpired.* expire 30 minutes after they are issued/,
      )
    })

    it('explains a missing scope or wrong tenant on 403', async () => {
      respondWith(
        jsonResponse(403, { Title: 'Forbidden', Status: 403, Detail: 'AuthorizationUnsuccessful' }),
      )

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'getInvoice', method: 'GET', path: '/Invoices/x' }),
      )

      expect((error as Error).message).toMatch(/lacks a scope .*XERO_TENANT_ID/)
    })

    it('carries Retry-After and the rate-limit problem on 429', async () => {
      respondWith(
        new Response('', {
          status: 429,
          headers: { 'Retry-After': '30', 'X-Rate-Limit-Problem': 'minute' },
        }),
      )

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'listInvoices', method: 'GET', path: '/Invoices' }),
      )

      expect(error).toMatchObject({
        status: 429,
        retryAfterSeconds: 30,
        rateLimitProblem: 'minute',
      })
      expect((error as Error).message).toMatch(/rate limit .*retryAfterSeconds/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'XeroHttp429' } }),
      )
    })

    it('keeps the start of a non-JSON error body', async () => {
      respondWith(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).toMatchObject({ status: 502, body: '<html>Bad gateway</html>' })
      expect((error as Error).message).toBe('Xero API error 502 during op')
    })

    it('wraps a network failure', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'getContact', method: 'GET', path: '/Contacts/x' }),
      )

      expect(error).toBeInstanceOf(XeroApiError)
      expect(error).toMatchObject({ status: undefined, operation: 'getContact', cause })
      expect((error as Error).message).toBe(
        'Xero getContact request failed before a response arrived',
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'XeroNetworkError' } }),
      )
    })

    it('wraps a timeout', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'listInvoices', method: 'GET', path: '/Invoices' }),
      )

      expect((error as Error).message).toBe(
        `Xero listInvoices timed out after ${XERO_TIMEOUT_MS} ms`,
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'XeroTimeout' } }),
      )
    })

    it('is never tagged for the API middleware to echo', async () => {
      respondWith(jsonResponse(404, { Message: 'Not found' }))

      const error = await rejectionOf(() =>
        xeroRequest({ operation: 'op', method: 'GET', path: '/a' }),
      )

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })
  })
})
