/**
 * Tests for OAuth token exchange: client credentials and refresh-token
 * grants, caching, renewal on 401 and failure reporting.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { clearSalesforceTokenCache, SalesforceApiError, salesforceRequest } from '../index.js'
import {
  callAt,
  callLines,
  INSTANCE,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  sfError,
  useSalesforceTestEnv,
} from './helpers.js'

const GET = { operation: 'getContact', method: 'GET', path: '/sobjects/Contact' } as const
const CLIENT_ID = '3MVG9-test-client-id'
const CLIENT_SECRET = 'test-client-secret-value'

/**
 * Builds a successful token response.
 * @param token - The access token.
 * @param extra - More fields (e.g. `expires_in`).
 * @returns The response.
 */
const tokenResponse = (token: string, extra: Record<string, unknown> = {}): Response =>
  jsonResponse(200, {
    access_token: token,
    instance_url: 'https://evil.example.com',
    id: `${INSTANCE}/id/00D/005`,
    token_type: 'Bearer',
    issued_at: '1765984800000',
    signature: 'sig',
    ...extra,
  })

describe('OAuth token exchange', () => {
  useSalesforceTestEnv()

  beforeEach(() => {
    delete process.env.SALESFORCE_ACCESS_TOKEN
    process.env.SALESFORCE_CLIENT_ID = CLIENT_ID
    process.env.SALESFORCE_CLIENT_SECRET = CLIENT_SECRET
  })

  it('exchanges client credentials at the configured host and sends the new token', async () => {
    respondWith(tokenResponse('exchanged-1'), jsonResponse(200, {}))

    await salesforceRequest(GET)

    const token = callAt(0)
    expect(token.url.href).toBe(`${INSTANCE}/services/oauth2/token`)
    expect(token.method).toBe('POST')
    expect(token.init.redirect).toBe('error')
    expect(token.init.signal).toBeInstanceOf(AbortSignal)
    expect(token.headers.get('content-type')).toBe('application/x-www-form-urlencoded')
    expect(Object.fromEntries(new URLSearchParams(String(token.body)))).toEqual({
      grant_type: 'client_credentials',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    })
    // The token response's instance_url is ignored: the bearer goes to the configured host.
    expect(callAt(1).url.origin).toBe(INSTANCE)
    expect(callAt(1).headers.get('authorization')).toBe('Bearer exchanged-1')
  })

  it('uses the refresh-token grant when SALESFORCE_REFRESH_TOKEN is set', async () => {
    process.env.SALESFORCE_REFRESH_TOKEN = 'refresh-me'
    respondWith(tokenResponse('exchanged-1'), jsonResponse(200, {}))

    await salesforceRequest(GET)

    expect(Object.fromEntries(new URLSearchParams(String(callAt(0).body)))).toEqual({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: 'refresh-me',
    })
  })

  it('prefers client credentials over a static access token', async () => {
    process.env.SALESFORCE_ACCESS_TOKEN = 'static-token'
    respondWith(tokenResponse('exchanged-1'), jsonResponse(200, {}))

    await salesforceRequest(GET)

    expect(callLines()).toEqual(['POST /services/oauth2/token', 'GET /sobjects/Contact'])
    expect(callAt(1).headers.get('authorization')).toBe('Bearer exchanged-1')
  })

  it('caches the token across calls', async () => {
    respondWith(tokenResponse('exchanged-1'), jsonResponse(200, {}), jsonResponse(200, {}))

    await salesforceRequest(GET)
    await salesforceRequest(GET)

    expect(callLines()).toEqual([
      'POST /services/oauth2/token',
      'GET /sobjects/Contact',
      'GET /sobjects/Contact',
    ])
    expect(callAt(2).headers.get('authorization')).toBe('Bearer exchanged-1')
  })

  it('shares one exchange between concurrent calls', async () => {
    mockFetch.mockImplementation(async (input) =>
      String(input).endsWith('/services/oauth2/token')
        ? tokenResponse('exchanged-1')
        : jsonResponse(200, {}),
    )

    await Promise.all([salesforceRequest(GET), salesforceRequest(GET), salesforceRequest(GET)])

    expect(callLines().filter((line) => line.includes('oauth2'))).toHaveLength(1)
  })

  it('renews the token once on a 401 and repeats the call', async () => {
    respondWith(
      tokenResponse('exchanged-1'),
      sfError(401, 'INVALID_SESSION_ID', 'Session expired or invalid'),
      tokenResponse('exchanged-2'),
      jsonResponse(200, { ok: true }),
    )

    const response = await salesforceRequest({ ...GET, method: 'POST', body: { a: 1 } })

    expect(response.body).toEqual({ ok: true })
    expect(callLines()).toEqual([
      'POST /services/oauth2/token',
      'POST /sobjects/Contact',
      'POST /services/oauth2/token',
      'POST /sobjects/Contact',
    ])
    expect(callAt(3).headers.get('authorization')).toBe('Bearer exchanged-2')
    expect(callAt(3).body).toEqual({ a: 1 })
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws when the renewed token is refused too', async () => {
    respondWith(
      tokenResponse('exchanged-1'),
      sfError(401, 'INVALID_SESSION_ID', 'Session expired or invalid'),
      tokenResponse('exchanged-2'),
      sfError(401, 'INVALID_SESSION_ID', 'Session expired or invalid'),
    )

    await expect(salesforceRequest(GET)).rejects.toMatchObject({
      status: 401,
      errorCode: 'INVALID_SESSION_ID',
    })
    expect(mockFetch).toHaveBeenCalledTimes(4)
  })

  it('exchanges again when the credentials change', async () => {
    respondWith(
      tokenResponse('exchanged-1'),
      jsonResponse(200, {}),
      tokenResponse('exchanged-2'),
      jsonResponse(200, {}),
    )

    await salesforceRequest(GET)
    process.env.SALESFORCE_CLIENT_SECRET = 'rotated-secret'
    await salesforceRequest(GET)

    expect(callAt(3).headers.get('authorization')).toBe('Bearer exchanged-2')
  })

  it('exchanges again after clearSalesforceTokenCache()', async () => {
    respondWith(
      tokenResponse('exchanged-1'),
      jsonResponse(200, {}),
      tokenResponse('exchanged-2'),
      jsonResponse(200, {}),
    )

    await salesforceRequest(GET)
    clearSalesforceTokenCache()
    await salesforceRequest(GET)

    expect(callAt(3).headers.get('authorization')).toBe('Bearer exchanged-2')
  })

  it('renews early when the token response reports an expiry', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-17T12:00:00Z') })
    respondWith(
      tokenResponse('exchanged-1', { expires_in: 3600 }),
      jsonResponse(200, {}),
      jsonResponse(200, {}),
      tokenResponse('exchanged-2', { expires_in: 3600 }),
      jsonResponse(200, {}),
    )

    await salesforceRequest(GET)
    vi.setSystemTime(new Date('2026-12-17T12:58:00Z'))
    await salesforceRequest(GET)
    vi.setSystemTime(new Date('2026-12-17T12:59:30Z'))
    await salesforceRequest(GET)

    expect(callAt(2).headers.get('authorization')).toBe('Bearer exchanged-1')
    expect(callAt(4).headers.get('authorization')).toBe('Bearer exchanged-2')
  })

  it('throws SalesforceApiError for a refused exchange, without the secret', async () => {
    respondWith(
      jsonResponse(400, {
        error: 'invalid_client',
        error_description: 'invalid client credentials',
      }),
    )

    const error = await rejectionOf(() => salesforceRequest(GET))

    expect(error).toBeInstanceOf(SalesforceApiError)
    expect(error).toMatchObject({
      status: 400,
      errorCode: 'invalid_client',
      operation: 'getContact',
      body: { error: 'invalid_client', error_description: 'invalid client credentials' },
    })
    expect((error as Error).message).toMatch(
      /^Salesforce token request \(client_credentials\) failed with 400 \(invalid_client\): invalid client credentials — check SALESFORCE_CLIENT_ID/,
    )
    expect((error as Error).message).toMatch(/Run As/)
    expect(JSON.stringify(error)).not.toContain(CLIENT_SECRET)
    expect((error as Error).message).not.toContain(CLIENT_SECRET)
    expect(error).not.toHaveProperty('statusCode')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'crm-salesforce',
      operation: 'getContact',
      error: { name: 'SalesforceAuthHttp400' },
      detail: 'invalid_client',
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('names the refresh token in a refused refresh-token exchange', async () => {
    process.env.SALESFORCE_REFRESH_TOKEN = 'refresh-me'
    respondWith(jsonResponse(400, { error: 'invalid_grant', error_description: 'expired' }))

    await expect(salesforceRequest(GET)).rejects.toThrow(/SALESFORCE_REFRESH_TOKEN/)
  })

  it('does not cache a failed exchange', async () => {
    respondWith(
      jsonResponse(400, { error: 'invalid_client' }),
      tokenResponse('exchanged-1'),
      jsonResponse(200, {}),
    )

    await rejectionOf(() => salesforceRequest(GET))
    await salesforceRequest(GET)

    expect(callAt(2).headers.get('authorization')).toBe('Bearer exchanged-1')
  })

  it('refuses a token response without an access token and does not attach its body', async () => {
    respondWith(jsonResponse(200, { token_type: 'Bearer', secretish: 'x' }))

    const error = await rejectionOf(() => salesforceRequest(GET))

    expect(error).toMatchObject({ status: 200, body: undefined })
    expect((error as Error).message).toBe('Salesforce token response carried no access_token')
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'SalesforceAuthInvalidResponse' } }),
    )
  })

  it('wraps a network failure and a timeout of the token request', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(salesforceRequest(GET)).rejects.toThrow(
      'Salesforce token request failed before a response arrived',
    )
    mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
    await expect(salesforceRequest(GET)).rejects.toThrow(/Salesforce token request timed out/)
    expect(vi.mocked(trackBondFailure).mock.calls.map(([args]) => args.error)).toEqual([
      { name: 'SalesforceAuthNetworkError' },
      { name: 'SalesforceAuthTimeout' },
    ])
  })
})
