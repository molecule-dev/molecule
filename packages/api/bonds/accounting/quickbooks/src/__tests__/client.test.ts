/**
 * Tests for the QuickBooks HTTP client: auth, realm, URLs, environments,
 * error mapping, telemetry and the query helpers.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { entityOf, queryAllRows, queryCount, queryRows } from '../client.js'
import {
  QUICKBOOKS_MINOR_VERSION,
  QUICKBOOKS_PRODUCTION_BASE_URL,
  QUICKBOOKS_SANDBOX_BASE_URL,
  QUICKBOOKS_TIMEOUT_MS,
  QuickBooksApiError,
  quickBooksRequest,
} from '../index.js'
import {
  callAt,
  countResponse,
  faultResponse,
  jsonResponse,
  mockFetch,
  REALM_ID,
  rejectionOf,
  respondWith,
  TOKEN,
  useQuickBooksTestEnv,
} from './helpers.js'

const OTHER_REALM = '4620816365214729'

/** A minimal GET the client tests reuse. */
const get = (path = '/companyinfo/1') => quickBooksRequest({ operation: 'op', method: 'GET', path })

describe('quickBooksRequest', () => {
  useQuickBooksTestEnv()

  describe('request', () => {
    it('calls the production company URL with the bearer token, JSON accept header and minor version, refusing redirects', async () => {
      respondWith(jsonResponse(200, {}))

      await quickBooksRequest({ operation: 'listAccounts', method: 'GET', path: '/query' })

      const call = callAt(0)
      expect(`${call.url.origin}${call.url.pathname}`).toBe(
        `${QUICKBOOKS_PRODUCTION_BASE_URL}/company/${REALM_ID}/query`,
      )
      expect(call.url.origin).toBe('https://quickbooks.api.intuit.com')
      expect(call.params).toEqual({ minorversion: QUICKBOOKS_MINOR_VERSION })
      expect(QUICKBOOKS_MINOR_VERSION).toBe('75')
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
    })

    it('sends a JSON body with a JSON content type only when there is a body', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await get()
      await quickBooksRequest({ operation: 'op', method: 'POST', path: '/bill', body: { x: 1 } })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).method).toBe('POST')
      expect(callAt(1).headers.get('content-type')).toBe('application/json')
      expect(callAt(1).body).toEqual({ x: 1 })
    })

    it('encodes query parameters, leaves undefined ones out and always pins the minor version', async () => {
      respondWith(jsonResponse(200, {}))

      await quickBooksRequest({
        operation: 'op',
        method: 'GET',
        path: '/query',
        query: {
          query: "select * from Customer where DisplayName = 'A&B \\'Ltd\\''",
          skip: undefined,
        },
      })

      expect(callAt(0).params).toEqual({
        query: "select * from Customer where DisplayName = 'A&B \\'Ltd\\''",
        minorversion: '75',
      })
    })

    it('uses the sandbox host when QUICKBOOKS_SANDBOX is true, 1 or yes', async () => {
      for (const flag of ['true', '1', 'yes']) {
        process.env.QUICKBOOKS_SANDBOX = flag
        respondWith(jsonResponse(200, {}))
        await get()
      }

      expect(mockFetch).toHaveBeenCalledTimes(3)
      for (const [input] of mockFetch.mock.calls) {
        expect(
          String(input).startsWith(`${QUICKBOOKS_SANDBOX_BASE_URL}/company/${REALM_ID}/`),
        ).toBe(true)
      }
    })

    it('uses production when QUICKBOOKS_SANDBOX is false, 0, no or empty', async () => {
      for (const flag of ['false', '0', 'no', '']) {
        process.env.QUICKBOOKS_SANDBOX = flag
        respondWith(jsonResponse(200, {}))
        await get()
      }

      expect(mockFetch).toHaveBeenCalledTimes(4)
      for (const [input] of mockFetch.mock.calls) {
        expect(new URL(String(input)).origin).toBe('https://quickbooks.api.intuit.com')
      }
    })

    it('refuses an unrecognised QUICKBOOKS_SANDBOX value instead of guessing production', async () => {
      process.env.QUICKBOOKS_SANDBOX = 'TRUE '

      const error = await rejectionOf(get)

      expect((error as Error).message).toMatch(/QUICKBOOKS_SANDBOX must be true or false/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('honors QUICKBOOKS_BASE_URL over the sandbox flag and trims its trailing slashes', async () => {
      process.env.QUICKBOOKS_SANDBOX = 'true'
      process.env.QUICKBOOKS_BASE_URL = 'http://127.0.0.1:4010/qbo/v3//'
      respondWith(jsonResponse(200, {}))

      await get('/invoice/129')

      const url = new URL(String(mockFetch.mock.calls[0]?.[0]))
      expect(`${url.origin}${url.pathname}`).toBe(
        `http://127.0.0.1:4010/qbo/v3/company/${REALM_ID}/invoice/129`,
      )
    })

    it.each(['not a url', 'ftp://example.com/v3', 'javascript:alert(1)'])(
      'refuses QUICKBOOKS_BASE_URL %j',
      async (value) => {
        process.env.QUICKBOOKS_BASE_URL = value

        const error = await rejectionOf(get)

        expect((error as Error).message).toMatch(/QUICKBOOKS_BASE_URL must be an http\(s\) URL/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('reads the token, realm id and environment on each call, not at import time', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      await get()
      process.env.QUICKBOOKS_ACCESS_TOKEN = 'refreshed-token'
      process.env.QUICKBOOKS_REALM_ID = OTHER_REALM
      process.env.QUICKBOOKS_SANDBOX = 'true'
      await get()

      expect(callAt(1).headers.get('authorization')).toBe('Bearer refreshed-token')
      expect(callAt(1).url.pathname).toBe(`/v3/company/${OTHER_REALM}/companyinfo/1`)
      expect(callAt(1).url.origin).toBe('https://sandbox-quickbooks.api.intuit.com')
    })

    it('hands an accepted non-2xx status back instead of throwing, without telemetry', async () => {
      respondWith(faultResponse(400, '610', 'Object Not Found'))

      const response = await quickBooksRequest({
        operation: 'op',
        method: 'GET',
        path: '/invoice/1',
        accept: [400],
      })

      expect(response.status).toBe(400)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('returns an empty body as undefined', async () => {
      respondWith(jsonResponse(200))

      expect((await get()).body).toBeUndefined()
    })
  })

  describe('credentials', () => {
    it('uses a fixed token, realm id and sandbox flag over the environment', async () => {
      respondWith(jsonResponse(200, {}))

      await quickBooksRequest(
        { operation: 'op', method: 'GET', path: '/a' },
        { accessToken: 'option-token', realmId: OTHER_REALM, sandbox: true },
      )

      expect(callAt(0).headers.get('authorization')).toBe('Bearer option-token')
      expect(callAt(0).url.origin).toBe('https://sandbox-quickbooks.api.intuit.com')
      expect(callAt(0).url.pathname).toBe(`/v3/company/${OTHER_REALM}/a`)
    })

    it('lets sandbox: false override QUICKBOOKS_SANDBOX=true', async () => {
      process.env.QUICKBOOKS_SANDBOX = 'true'
      respondWith(jsonResponse(200, {}))

      await quickBooksRequest({ operation: 'op', method: 'GET', path: '/a' }, { sandbox: false })

      expect(callAt(0).url.origin).toBe('https://quickbooks.api.intuit.com')
    })

    it('asks a token function for the current token on every call', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))
      const tokens = ['first-token', 'second-token']
      const accessToken = vi.fn(async () => tokens.shift() ?? '')

      await quickBooksRequest({ operation: 'op', method: 'GET', path: '/a' }, { accessToken })
      await quickBooksRequest({ operation: 'op', method: 'GET', path: '/a' }, { accessToken })

      expect(accessToken).toHaveBeenCalledTimes(2)
      expect(callAt(0).headers.get('authorization')).toBe('Bearer first-token')
      expect(callAt(1).headers.get('authorization')).toBe('Bearer second-token')
    })

    it('rejects a token function that returns no token, without calling QuickBooks', async () => {
      const error = await rejectionOf(() =>
        quickBooksRequest(
          { operation: 'op', method: 'GET', path: '/a' },
          { accessToken: () => '' },
        ),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(/must return the current QuickBooks access token/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws the tagged config-missing error naming QUICKBOOKS_ACCESS_TOKEN without calling QuickBooks', async () => {
      delete process.env.QUICKBOOKS_ACCESS_TOKEN

      const error = await rejectionOf(get)

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(/QUICKBOOKS_ACCESS_TOKEN/)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws the tagged config-missing error naming QUICKBOOKS_REALM_ID without calling QuickBooks', async () => {
      delete process.env.QUICKBOOKS_REALM_ID

      const error = await rejectionOf(get)

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(/QUICKBOOKS_REALM_ID/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each(['Ada Lovelace Ltd', '9341453050298765/../../other', '93414530 50298765', '-1'])(
      'refuses the realm id %j before it reaches the URL',
      async (realmId) => {
        process.env.QUICKBOOKS_REALM_ID = realmId

        const error = await rejectionOf(get)

        expect((error as Error).message).toMatch(/QUICKBOOKS_REALM_ID must be the numeric/)
        expect(error).not.toHaveProperty('statusCode')
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )
  })

  describe('failures', () => {
    it('throws QuickBooksApiError with the fault type, errors, code and intuit_tid, and reports the class', async () => {
      respondWith(
        faultResponse(
          400,
          '2020',
          'Required param missing, need to supply the required value for the API',
          'Required parameter Line.DetailType is missing in the request',
        ),
      )

      const error = await rejectionOf(() =>
        quickBooksRequest({
          operation: 'createInvoice',
          method: 'POST',
          path: '/invoice',
          body: {},
        }),
      )

      expect(error).toBeInstanceOf(QuickBooksApiError)
      expect(error).toMatchObject({
        name: 'QuickBooksApiError',
        status: 400,
        type: 'ValidationFault',
        code: '2020',
        operation: 'createInvoice',
        intuitTid: '1-6761a2b3-0f1e2d3c4b5a69788796a5b4',
        errors: [
          {
            code: '2020',
            message: 'Required param missing, need to supply the required value for the API',
            detail: 'Required parameter Line.DetailType is missing in the request',
          },
        ],
      })
      expect((error as Error).message).toBe(
        'QuickBooks API error 400 (ValidationFault) during createInvoice: Required param missing, ' +
          'need to supply the required value for the API: Required parameter Line.DetailType is ' +
          'missing in the request [2020]',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'accounting-quickbooks',
        operation: 'createInvoice',
        error: { name: 'QuickBooksHttp400' },
        detail: 'ValidationFault',
      })
    })

    it("reads the lower-case fault of an authentication failure and explains the token's one-hour life", async () => {
      respondWith(
        jsonResponse(401, {
          warnings: null,
          intuitObject: null,
          fault: {
            error: [
              {
                message: 'message=AuthenticationFailed; errorCode=003200; statusCode=401',
                detail: 'Token expired: AB11…',
                code: '3200',
                element: null,
              },
            ],
            type: 'AUTHENTICATION',
          },
          report: null,
          queryResponse: null,
          batchItemResponse: [],
          attachableResponse: [],
          syncErrorResponse: null,
          requestId: null,
          time: 1797465600000,
          status: null,
          cdcresponse: [],
        }),
      )

      const error = await rejectionOf(get)

      expect(error).toMatchObject({ status: 401, type: 'AUTHENTICATION', code: '3200' })
      expect((error as Error).message).toMatch(
        /^QuickBooks API error 401 \(AUTHENTICATION\) during op: message=AuthenticationFailed.*Token expired.* expire one hour after they are issued/,
      )
    })

    it('explains a missing scope or wrong company on 403', async () => {
      respondWith(
        faultResponse(403, '003100', 'ApplicationAuthorizationFailed', '', 'AuthorizationFault'),
      )

      const error = await rejectionOf(get)

      expect((error as Error).message).toMatch(
        /com\.intuit\.quickbooks\.accounting scope.*QUICKBOOKS_REALM_ID/,
      )
    })

    it('carries Retry-After on 429 and explains the rate limit', async () => {
      respondWith(new Response('', { status: 429, headers: { 'Retry-After': '60' } }))

      const error = await rejectionOf(get)

      expect(error).toMatchObject({ status: 429, retryAfterSeconds: 60 })
      expect((error as Error).message).toMatch(/rate limit/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'QuickBooksHttp429' } }),
      )
    })

    it('keeps the start of a non-JSON error body', async () => {
      respondWith(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(get)

      expect(error).toMatchObject({ status: 502, body: '<html>Bad gateway</html>', errors: [] })
      expect((error as Error).message).toBe('QuickBooks API error 502 during op')
    })

    it('treats a 200 answer carrying a Fault as a failure, never as data', async () => {
      respondWith(
        faultResponse(
          200,
          '4000',
          'Error parsing query',
          'QueryParserError: Encountered " <STRING> "x"" at line 1, column 40.',
          'ValidationFault',
        ),
      )

      const error = await rejectionOf(() => queryRows('listInvoices', { entity: 'Invoice' }, {}))

      expect(error).toMatchObject({ status: 200, code: '4000' })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'QuickBooksHttp200' } }),
      )
    })

    it('wraps a network failure', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() =>
        quickBooksRequest({ operation: 'getContact', method: 'GET', path: '/customer/1' }),
      )

      expect(error).toBeInstanceOf(QuickBooksApiError)
      expect(error).toMatchObject({ status: undefined, operation: 'getContact', cause })
      expect((error as Error).message).toBe(
        'QuickBooks getContact request failed before a response arrived',
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'QuickBooksNetworkError' } }),
      )
    })

    it('wraps a timeout', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() =>
        quickBooksRequest({ operation: 'listInvoices', method: 'GET', path: '/query' }),
      )

      expect((error as Error).message).toBe(
        `QuickBooks listInvoices timed out after ${QUICKBOOKS_TIMEOUT_MS} ms`,
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'QuickBooksTimeout' } }),
      )
    })

    it('is never tagged for the API middleware to echo', async () => {
      respondWith(faultResponse(404, '', 'Not found'))

      const error = await rejectionOf(get)

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })
  })
})

describe('query helpers', () => {
  useQuickBooksTestEnv()

  it('queryRows sends the statement and returns the rows of the entity', async () => {
    respondWith(jsonResponse(200, { QueryResponse: { Item: [{ Id: '1' }], startPosition: 1 } }))

    const rows = await queryRows('op', { entity: 'Item', where: ['Active = true'] }, {})

    expect(rows).toEqual([{ Id: '1' }])
    expect(callAt(0).path).toBe('/query')
    expect(callAt(0).statement).toBe('select * from Item where Active = true')
  })

  it('queryRows reads an empty QueryResponse as no rows', async () => {
    respondWith(jsonResponse(200, { QueryResponse: {} }))

    await expect(queryRows('op', { entity: 'Bill' }, {})).resolves.toEqual([])
  })

  it('queryRows rejects a body without a QueryResponse or with a non-array entity', async () => {
    respondWith(
      jsonResponse(200, { Invoice: [] }),
      jsonResponse(200, { QueryResponse: { Bill: {} } }),
    )

    const missing = await rejectionOf(() => queryRows('op', { entity: 'Bill' }, {}))
    const notArray = await rejectionOf(() => queryRows('op', { entity: 'Bill' }, {}))

    expect((missing as Error).message).toMatch(/not an object with a QueryResponse/)
    expect((notArray as Error).message).toMatch(/not a QueryResponse with a Bill array/)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'QuickBooksInvalidResponse' } }),
    )
  })

  it('queryCount reads totalCount, and an empty QueryResponse as zero', async () => {
    respondWith(countResponse(42), jsonResponse(200, { QueryResponse: {} }))

    await expect(
      queryCount('op', { entity: 'Invoice', where: ["Balance > '0'"] }, {}),
    ).resolves.toBe(42)
    await expect(queryCount('op', { entity: 'Invoice' }, {})).resolves.toBe(0)
    expect(callAt(0).statement).toBe("select count(*) from Invoice where Balance > '0'")
  })

  it('queryCount rejects a QueryResponse without a usable count', async () => {
    respondWith(jsonResponse(200, { QueryResponse: { Invoice: [] } }))

    const error = await rejectionOf(() => queryCount('op', { entity: 'Invoice' }, {}))

    expect((error as Error).message).toMatch(/not a QueryResponse with a totalCount/)
  })

  it('queryAllRows pages 1,000 rows at a time until a short page', async () => {
    const full = Array.from({ length: 1000 }, (_unused, index) => ({ Id: String(index + 1) }))
    respondWith(
      jsonResponse(200, { QueryResponse: { Account: full } }),
      jsonResponse(200, { QueryResponse: { Account: [{ Id: '1001' }] } }),
    )

    const rows = await queryAllRows('op', { entity: 'Account' }, {}, 5)

    expect(rows).toHaveLength(1001)
    expect(callAt(0).statement).toBe('select * from Account STARTPOSITION 1 MAXRESULTS 1000')
    expect(callAt(1).statement).toBe('select * from Account STARTPOSITION 1001 MAXRESULTS 1000')
  })

  it('queryAllRows refuses to return a partial list past its page limit', async () => {
    const full = Array.from({ length: 1000 }, (_unused, index) => ({ Id: String(index + 1) }))
    mockFetch.mockImplementation(async () => jsonResponse(200, { QueryResponse: { Item: full } }))

    const error = await rejectionOf(() => queryAllRows('createInvoice', { entity: 'Item' }, {}, 2))

    expect(error).toBeInstanceOf(QuickBooksApiError)
    expect((error as Error).message).toMatch(/matched more than 2000 Item records/)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'QuickBooksTooManyRows' } }),
    )
  })

  it('entityOf rejects a body without the entity or its Id', () => {
    const headers = new Headers()

    expect(
      entityOf('op', { status: 200, body: { Invoice: { Id: '1' } }, headers }, 'Invoice'),
    ).toEqual({ Id: '1' })
    expect(() =>
      entityOf('op', { status: 200, body: { Bill: { Id: '1' } }, headers }, 'Invoice'),
    ).toThrow(/not an object with the Invoice/)
    expect(() =>
      entityOf('op', { status: 200, body: { Invoice: {} }, headers }, 'Invoice'),
    ).toThrow(QuickBooksApiError)
  })
})
