/**
 * Tests for the Plaid bank-connections provider and its HTTP client.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import * as core from '@molecule/api-bank-connections'
import { unbond } from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  bankConnectionsPlaidSecretDefinitions,
  createLinkToken,
  exchangePublicToken,
  getAccounts,
  PLAID_API_VERSION,
  PLAID_BASE_URLS,
  PLAID_MAX_SYNC_COUNT,
  PLAID_TIMEOUT_MS,
  PlaidApiError,
  plaidRequest,
  provider,
  removeConnection,
  resolveBaseUrl,
  resolvePlaidEnvironment,
  syncTransactions,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const CLIENT_ID = 'test-plaid-client-id'
const SECRET = 'test-plaid-secret-value-0123456789'
const ACCESS_TOKEN = 'access-sandbox-1f0c2a3b-secret-token'
const PUBLIC_TOKEN = 'public-sandbox-9e8d7c6b-one-time'

/**
 * Builds a JSON `Response` the way Plaid answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Builds a Plaid error response.
 * @param status - HTTP status.
 * @param fields - The error fields to set.
 * @returns The response.
 */
const plaidError = (status: number, fields: Record<string, unknown>): Response =>
  jsonResponse(status, {
    error_type: 'INVALID_INPUT',
    error_code: 'INVALID_FIELD',
    error_message: 'something is wrong',
    display_message: null,
    request_id: 'req-err-1',
    ...fields,
  })

/**
 * Reads the single request the client made.
 * @returns The URL, init, headers and decoded JSON body of the only fetch call.
 */
const onlyRequest = (): {
  url: string
  init: RequestInit
  headers: Headers
  body: Record<string, unknown>
} => {
  expect(mockFetch).toHaveBeenCalledTimes(1)
  const [input, init] = mockFetch.mock.calls[0] ?? []
  if (!init) throw new Error('fetch was called without init')
  return {
    url: String(input),
    init,
    headers: new Headers(init.headers),
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
  }
}

/**
 * Runs a call that must throw and returns what it threw.
 * @param run - The call expected to reject.
 * @returns The rejection value.
 */
const rejectionOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to reject, but it resolved')
}

/**
 * Narrows a rejection to a `PlaidApiError`.
 * @param run - The call expected to reject with a `PlaidApiError`.
 * @returns The error.
 */
const plaidErrorOf = async (run: () => Promise<unknown>): Promise<PlaidApiError> => {
  const error = await rejectionOf(run)
  expect(error).toBeInstanceOf(PlaidApiError)
  if (!(error instanceof PlaidApiError)) throw new Error('not a PlaidApiError')
  return error
}

/** A Plaid `/accounts/get` account with every field set. */
const plaidCheckingAccount = {
  account_id: 'BxBXxLj1m4HMXBm9WZZmCWVbPjX16EHwv99vp',
  balances: {
    available: 100,
    current: 110,
    iso_currency_code: 'USD',
    limit: null,
    unofficial_currency_code: null,
  },
  mask: '0000',
  name: 'Plaid Checking',
  official_name: 'Plaid Gold Standard 0% Interest Checking',
  subtype: 'checking',
  type: 'depository',
}

/** A Plaid `/transactions/sync` transaction with every mapped field set. */
const plaidTransaction = {
  account_id: 'BxBXxLj1m4HMXBm9WZZmCWVbPjX16EHwv99vp',
  amount: 12.5,
  iso_currency_code: 'USD',
  unofficial_currency_code: null,
  category: ['Food and Drink', 'Restaurants', 'Coffee Shop'],
  date: '2026-12-01',
  authorized_date: '2026-11-30',
  merchant_name: 'Starbucks',
  name: 'STARBUCKS #1234',
  pending: false,
  personal_finance_category: {
    primary: 'FOOD_AND_DRINK',
    detailed: 'FOOD_AND_DRINK_COFFEE',
    confidence_level: 'VERY_HIGH',
  },
  transaction_id: 'lPNjeW1nR6CDn5okmGQ6hEpMo4lLNoSrzqDje',
}

describe('@molecule/api-bank-connections-plaid', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.PLAID_CLIENT_ID = CLIENT_ID
    process.env.PLAID_SECRET = SECRET
    delete process.env.PLAID_ENV
    delete process.env.PLAID_BASE_URL
    unbond(core.BOND_TYPE)
  })

  afterEach(() => {
    process.env = originalEnv
    vi.unstubAllGlobals()
  })

  describe('request contract', () => {
    it('POSTs JSON to the sandbox host with credentials in headers, pinned version, no redirects', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-1' }))

      await removeConnection(ACCESS_TOKEN)

      const { url, init, headers, body } = onlyRequest()
      expect(url).toBe('https://sandbox.plaid.com/item/remove')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('PLAID-CLIENT-ID')).toBe(CLIENT_ID)
      expect(headers.get('PLAID-SECRET')).toBe(SECRET)
      expect(headers.get('Plaid-Version')).toBe(PLAID_API_VERSION)
      expect(headers.get('Content-Type')).toBe('application/json')
      expect(headers.get('Accept')).toBe('application/json')
      // Credentials travel only in headers, never in the body or the URL.
      expect(body).toEqual({ access_token: ACCESS_TOKEN })
      expect(url).not.toContain(SECRET)
      expect(String(init.body)).not.toContain(SECRET)
    })

    it('trims whitespace around credentials pasted with a trailing newline', async () => {
      process.env.PLAID_CLIENT_ID = `  ${CLIENT_ID}\n`
      process.env.PLAID_SECRET = `${SECRET}\n`
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-1' }))

      await removeConnection(ACCESS_TOKEN)

      const { headers } = onlyRequest()
      expect(headers.get('PLAID-CLIENT-ID')).toBe(CLIENT_ID)
      expect(headers.get('PLAID-SECRET')).toBe(SECRET)
    })

    it('reads the environment on each call, not at import time', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, { request_id: 'req-1' }))

      await removeConnection(ACCESS_TOKEN)
      process.env.PLAID_ENV = 'production'
      process.env.PLAID_SECRET = 'rotated-production-secret-value'
      await removeConnection(ACCESS_TOKEN)

      const second = mockFetch.mock.calls[1]
      expect(String(second?.[0])).toBe('https://production.plaid.com/item/remove')
      expect(new Headers(second?.[1]?.headers).get('PLAID-SECRET')).toBe(
        'rotated-production-secret-value',
      )
    })
  })

  describe('environment and base URL', () => {
    it('maps PLAID_ENV to Plaid hosts, defaulting to sandbox', () => {
      expect(PLAID_BASE_URLS).toEqual({
        sandbox: 'https://sandbox.plaid.com',
        production: 'https://production.plaid.com',
      })
      expect(resolvePlaidEnvironment()).toBe('sandbox')
      expect(resolveBaseUrl()).toBe('https://sandbox.plaid.com')
      process.env.PLAID_ENV = 'production'
      expect(resolveBaseUrl()).toBe('https://production.plaid.com')
      process.env.PLAID_ENV = ' Production '
      expect(resolvePlaidEnvironment()).toBe('production')
      process.env.PLAID_ENV = ''
      expect(resolvePlaidEnvironment()).toBe('sandbox')
    })

    it.each(['development', 'prod', 'live'])(
      'refuses PLAID_ENV=%s with a tagged 503 config error and no request',
      async (value) => {
        process.env.PLAID_ENV = value

        const error = await rejectionOf(() => getAccounts(ACCESS_TOKEN))

        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect(String(error)).toMatch(/PLAID_ENV is invalid.*'sandbox'.*'production'/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('PLAID_BASE_URL overrides PLAID_ENV and loses its trailing slash', async () => {
      process.env.PLAID_ENV = 'production'
      process.env.PLAID_BASE_URL = 'https://plaid-proxy.example.com/v1/'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-1' }))

      await removeConnection(ACCESS_TOKEN)

      expect(onlyRequest().url).toBe('https://plaid-proxy.example.com/v1/item/remove')
    })

    it.each(['http://localhost:4010', 'http://127.0.0.1:4010', 'http://[::1]:4010'])(
      'allows a plain-http PLAID_BASE_URL on loopback (%s)',
      (value) => {
        process.env.PLAID_BASE_URL = value
        expect(resolveBaseUrl()).toBe(value)
      },
    )

    it.each([
      ['http://plaid-proxy.example.com', /must use https/],
      ['ftp://sandbox.plaid.com', /must use https/],
      ['sandbox.plaid.com', /absolute URL/],
    ])('refuses PLAID_BASE_URL=%s before sending the secret', async (value, message) => {
      process.env.PLAID_BASE_URL = value

      const error = await rejectionOf(() => getAccounts(ACCESS_TOKEN))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('missing credentials', () => {
    it.each(['PLAID_CLIENT_ID', 'PLAID_SECRET'])(
      'throws a tagged config-missing error naming %s and sends nothing',
      async (key) => {
        delete process.env[key]

        const error = await rejectionOf(() => getAccounts(ACCESS_TOKEN))

        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect(String(error)).toContain(`${key} is not set`)
        expect(String(error)).toContain('dashboard.plaid.com')
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('treats a whitespace-only secret as missing', async () => {
      process.env.PLAID_SECRET = '   '

      const error = await rejectionOf(() => getAccounts(ACCESS_TOKEN))

      expect(String(error)).toContain('PLAID_SECRET is not set')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('createLinkToken', () => {
    it('sends the user id, app name and defaults, and maps the token', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          link_token: 'link-sandbox-af1a0311-da53-4636-b754-dd15cc058176',
          expiration: '2026-12-17T22:00:00Z',
          request_id: 'req-link',
        }),
      )

      await expect(
        createLinkToken({ userId: 'user-123', clientName: 'Budgetly' }),
      ).resolves.toEqual({
        linkToken: 'link-sandbox-af1a0311-da53-4636-b754-dd15cc058176',
        expiration: '2026-12-17T22:00:00Z',
      })

      const { url, body } = onlyRequest()
      expect(url).toBe('https://sandbox.plaid.com/link/token/create')
      expect(body).toEqual({
        client_name: 'Budgetly',
        user: { client_user_id: 'user-123' },
        products: ['transactions'],
        country_codes: ['US'],
        language: 'en',
      })
    })

    it('maps every option to its Plaid field', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { link_token: 'link-1', expiration: '2026-12-17T22:00:00Z' }),
      )

      await createLinkToken({
        userId: 'user-123',
        clientName: 'Budgetly',
        products: ['transactions', 'auth'],
        countryCodes: ['US', 'CA'],
        language: 'fr',
        redirectUri: 'https://app.example.com/oauth-return',
        webhookUrl: 'https://api.example.com/webhooks/plaid',
      })

      expect(onlyRequest().body).toEqual({
        client_name: 'Budgetly',
        user: { client_user_id: 'user-123' },
        products: ['transactions', 'auth'],
        country_codes: ['US', 'CA'],
        language: 'fr',
        redirect_uri: 'https://app.example.com/oauth-return',
        webhook: 'https://api.example.com/webhooks/plaid',
      })
    })

    it.each([
      [{ userId: '', clientName: 'Budgetly' }, /userId/],
      [{ userId: '   ', clientName: 'Budgetly' }, /userId/],
      [{ userId: 'user-123', clientName: '' }, /clientName/],
    ])('rejects %o with a TypeError and no request', async (params, message) => {
      const error = await rejectionOf(() => createLinkToken(params))

      expect(error).toBeInstanceOf(TypeError)
      expect(String(error)).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws PlaidApiError when the response lacks link_token', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { expiration: '2026-12-17T22:00:00Z', request_id: 'req-x' }),
      )

      const error = await plaidErrorOf(() =>
        createLinkToken({ userId: 'user-123', clientName: 'Budgetly' }),
      )

      expect(error.operation).toBe('linkTokenCreate')
      expect(error.requestId).toBe('req-x')
      expect(error.message).toMatch(/link_token or expiration is missing/)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'bank-connections-plaid',
        operation: 'linkTokenCreate',
        error: { name: 'PlaidInvalidResponse' },
      })
    })
  })

  describe('exchangePublicToken', () => {
    it('exchanges the public token for the access token and item id', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          access_token: ACCESS_TOKEN,
          item_id: 'M5eVJqLnv3tbzdngLDp9FL5OlDNxlNhlE55op',
          request_id: 'req-exchange',
        }),
      )

      await expect(exchangePublicToken(PUBLIC_TOKEN)).resolves.toEqual({
        accessToken: ACCESS_TOKEN,
        itemId: 'M5eVJqLnv3tbzdngLDp9FL5OlDNxlNhlE55op',
      })

      const { url, body } = onlyRequest()
      expect(url).toBe('https://sandbox.plaid.com/item/public_token/exchange')
      expect(body).toEqual({ public_token: PUBLIC_TOKEN })
    })

    it('rejects an empty public token without a request', async () => {
      await expect(exchangePublicToken('')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('surfaces Plaid error fields on PlaidApiError, untagged, and reports the class', async () => {
      mockFetch.mockResolvedValueOnce(
        plaidError(400, {
          error_type: 'INVALID_INPUT',
          error_code: 'INVALID_PUBLIC_TOKEN',
          error_message:
            'provided public token is expired. Public tokens expire 30 minutes after creation',
          display_message: 'Please reconnect your bank.',
          request_id: 'req-bad-public',
        }),
      )

      const error = await plaidErrorOf(() => exchangePublicToken(PUBLIC_TOKEN))

      expect(error.name).toBe('PlaidApiError')
      expect(error.operation).toBe('itemPublicTokenExchange')
      expect(error.status).toBe(400)
      expect(error.code).toBe('INVALID_PUBLIC_TOKEN')
      expect(error.type).toBe('INVALID_INPUT')
      expect(error.requestId).toBe('req-bad-public')
      expect(error.displayMessage).toBe('Please reconnect your bank.')
      expect(error.message).toBe(
        'Plaid itemPublicTokenExchange failed: HTTP 400 INVALID_INPUT INVALID_PUBLIC_TOKEN — provided public token is expired. Public tokens expire 30 minutes after creation',
      )
      // Plaid's status describes OUR request to Plaid; the middleware must not echo it.
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'bank-connections-plaid',
        operation: 'itemPublicTokenExchange',
        error: { name: 'PlaidHttp400' },
        detail: 'INVALID_PUBLIC_TOKEN',
      })
    })
  })

  describe('secrecy', () => {
    it('redacts the access token, public token and secret from error messages', async () => {
      mockFetch.mockResolvedValueOnce(
        plaidError(400, {
          error_code: 'INVALID_ACCESS_TOKEN',
          error_message: `bad token ${ACCESS_TOKEN} for secret ${SECRET}`,
          display_message: `token ${ACCESS_TOKEN}`,
        }),
      )

      const error = await plaidErrorOf(() => getAccounts(ACCESS_TOKEN))

      const everything = `${error.message} ${error.displayMessage ?? ''} ${JSON.stringify(error)} ${String(error.stack)}`
      expect(everything).not.toContain(ACCESS_TOKEN)
      expect(everything).not.toContain(SECRET)
      expect(error.message).toContain('bad token [REDACTED] for secret [REDACTED]')
      expect(error.displayMessage).toBe('token [REDACTED]')
    })

    it('never reports a token, secret or message to telemetry', async () => {
      mockFetch.mockResolvedValueOnce(
        plaidError(400, { error_message: `leak ${ACCESS_TOKEN}`, error_code: 'INVALID_FIELD' }),
      )

      await rejectionOf(() => getAccounts(ACCESS_TOKEN))

      expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(ACCESS_TOKEN)
      expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(SECRET)
    })

    it('writes nothing to the console on success or failure', async () => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(() => undefined),
      )
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { accounts: [], request_id: 'r' }))
      mockFetch.mockResolvedValueOnce(plaidError(500, { error_code: 'INTERNAL_SERVER_ERROR' }))
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      await getAccounts(ACCESS_TOKEN)
      await rejectionOf(() => getAccounts(ACCESS_TOKEN))
      await rejectionOf(() => getAccounts(ACCESS_TOKEN))

      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    })
  })

  describe('transport failures', () => {
    it('wraps a network failure as PlaidApiError with the cause', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await plaidErrorOf(() => getAccounts(ACCESS_TOKEN))

      expect(error.status).toBeUndefined()
      expect(error.cause).toBe(cause)
      expect(error.message).toBe('Plaid accountsGet failed before a response arrived')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'bank-connections-plaid',
        operation: 'accountsGet',
        error: { name: 'PlaidNetworkError' },
      })
    })

    it('reports a timeout as PlaidTimeout', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await plaidErrorOf(() => getAccounts(ACCESS_TOKEN))

      expect(error.message).toBe(`Plaid accountsGet timed out after ${PLAID_TIMEOUT_MS} ms`)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'PlaidTimeout' } }),
      )
    })

    it('handles a non-JSON error page by status alone', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await plaidErrorOf(() => getAccounts(ACCESS_TOKEN))

      expect(error.status).toBe(502)
      expect(error.code).toBeUndefined()
      expect(error.message).toBe('Plaid accountsGet failed: HTTP 502')
    })

    it('rejects a 2xx body that is not a JSON object', async () => {
      mockFetch.mockResolvedValueOnce(new Response('[]', { status: 200 }))

      const error = await plaidErrorOf(() => getAccounts(ACCESS_TOKEN))

      expect(error.message).toMatch(/not a JSON object/)
    })

    it('plaidRequest is exported for other endpoints with the same contract', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { item: { item_id: 'i' }, request_id: 'r' }),
      )

      await expect(
        plaidRequest({
          operation: 'itemGet',
          path: '/item/get',
          body: { access_token: ACCESS_TOKEN },
          redact: [ACCESS_TOKEN],
        }),
      ).resolves.toEqual({ item: { item_id: 'i' }, request_id: 'r' })
      expect(onlyRequest().url).toBe('https://sandbox.plaid.com/item/get')
    })
  })

  describe('getAccounts', () => {
    it('maps every account field', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          accounts: [
            plaidCheckingAccount,
            {
              account_id: 'acc-crypto',
              balances: {
                available: null,
                current: 0.5,
                iso_currency_code: null,
                unofficial_currency_code: 'BTC',
              },
              mask: null,
              name: 'Wallet',
              official_name: null,
              subtype: null,
              type: 'other',
            },
          ],
          item: { item_id: 'item-1' },
          request_id: 'req-accounts',
        }),
      )

      const accounts = await getAccounts(ACCESS_TOKEN)

      expect(onlyRequest()).toMatchObject({
        url: 'https://sandbox.plaid.com/accounts/get',
        body: { access_token: ACCESS_TOKEN },
      })
      expect(accounts).toEqual([
        {
          id: 'BxBXxLj1m4HMXBm9WZZmCWVbPjX16EHwv99vp',
          name: 'Plaid Checking',
          officialName: 'Plaid Gold Standard 0% Interest Checking',
          mask: '0000',
          type: 'depository',
          subtype: 'checking',
          balances: { current: 110, available: 100, limit: null, currencyCode: 'USD' },
        },
        {
          id: 'acc-crypto',
          name: 'Wallet',
          type: 'other',
          balances: { current: 0.5, available: null, currencyCode: 'BTC' },
        },
      ])
      // An absent limit stays absent; a null optional string does not become a key.
      expect(accounts[1]?.balances).not.toHaveProperty('limit')
      expect(accounts[1]).not.toHaveProperty('mask')
    })

    it('keeps a credit limit', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          accounts: [
            {
              ...plaidCheckingAccount,
              type: 'credit',
              subtype: 'credit card',
              balances: { ...plaidCheckingAccount.balances, limit: 2000 },
            },
          ],
        }),
      )

      const [account] = await getAccounts(ACCESS_TOKEN)

      expect(account?.balances.limit).toBe(2000)
    })

    it.each([
      ['accounts is not an array', { accounts: null }],
      ['an account is not an object', { accounts: ['x'] }],
      [
        'an account lacks account_id, name, type or balances',
        { accounts: [{ ...plaidCheckingAccount, balances: undefined }] },
      ],
      [
        'an account lacks account_id, name, type or balances',
        { accounts: [{ ...plaidCheckingAccount, account_id: '' }] },
      ],
    ])('throws PlaidApiError when %s', async (what, body) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, body))

      const error = await plaidErrorOf(() => getAccounts(ACCESS_TOKEN))

      expect(error.message).toContain(what)
    })

    it('rejects an empty access token without a request', async () => {
      await expect(getAccounts('')).rejects.toThrow(/accessToken must be a non-empty string/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('surfaces ITEM_LOGIN_REQUIRED as the error code', async () => {
      mockFetch.mockResolvedValueOnce(
        plaidError(400, {
          error_type: 'ITEM_ERROR',
          error_code: 'ITEM_LOGIN_REQUIRED',
          error_message:
            "the login details of this item have changed (credentials, MFA, or required user action) and a user login is required to update this information. use Link's update mode to restore the item to a good state",
        }),
      )

      const error = await plaidErrorOf(() => getAccounts(ACCESS_TOKEN))

      expect(error.code).toBe('ITEM_LOGIN_REQUIRED')
      expect(error.type).toBe('ITEM_ERROR')
    })
  })

  describe('syncTransactions', () => {
    it('omits the cursor on a first sync and maps a full page', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          added: [plaidTransaction],
          modified: [
            {
              ...plaidTransaction,
              transaction_id: 'txn-legacy',
              personal_finance_category: null,
              merchant_name: null,
              iso_currency_code: null,
              unofficial_currency_code: 'DOGE',
              pending: true,
              amount: -250,
            },
          ],
          removed: [{ transaction_id: 'txn-gone', account_id: 'acc' }],
          next_cursor: 'cursor-2',
          has_more: true,
          transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE',
          request_id: 'req-sync',
        }),
      )

      const page = await syncTransactions(ACCESS_TOKEN)

      expect(onlyRequest()).toMatchObject({
        url: 'https://sandbox.plaid.com/transactions/sync',
        body: { access_token: ACCESS_TOKEN },
      })
      expect(onlyRequest().body).not.toHaveProperty('cursor')
      expect(page).toEqual({
        added: [
          {
            id: 'lPNjeW1nR6CDn5okmGQ6hEpMo4lLNoSrzqDje',
            accountId: 'BxBXxLj1m4HMXBm9WZZmCWVbPjX16EHwv99vp',
            amount: 12.5,
            currencyCode: 'USD',
            date: '2026-12-01',
            name: 'STARBUCKS #1234',
            merchantName: 'Starbucks',
            pending: false,
            category: ['FOOD_AND_DRINK', 'FOOD_AND_DRINK_COFFEE'],
          },
        ],
        modified: [
          {
            id: 'txn-legacy',
            accountId: 'BxBXxLj1m4HMXBm9WZZmCWVbPjX16EHwv99vp',
            amount: -250,
            currencyCode: 'DOGE',
            date: '2026-12-01',
            name: 'STARBUCKS #1234',
            pending: true,
            category: ['Food and Drink', 'Restaurants', 'Coffee Shop'],
          },
        ],
        removed: ['txn-gone'],
        nextCursor: 'cursor-2',
        hasMore: true,
      })
    })

    it('sends the stored cursor and page size', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          added: [],
          modified: [],
          removed: [],
          next_cursor: 'c3',
          has_more: false,
        }),
      )

      await expect(syncTransactions(ACCESS_TOKEN, { cursor: 'c2', count: 500 })).resolves.toEqual({
        added: [],
        modified: [],
        removed: [],
        nextCursor: 'c3',
        hasMore: false,
      })
      expect(onlyRequest().body).toEqual({ access_token: ACCESS_TOKEN, cursor: 'c2', count: 500 })
    })

    it("treats cursor '' as a first sync", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          added: [],
          modified: [],
          removed: [],
          next_cursor: 'c1',
          has_more: false,
        }),
      )

      await syncTransactions(ACCESS_TOKEN, { cursor: '' })

      expect(onlyRequest().body).toEqual({ access_token: ACCESS_TOKEN })
    })

    it('omits category when Plaid sends neither taxonomy, and falls back for a missing name', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          added: [
            {
              ...plaidTransaction,
              personal_finance_category: null,
              category: null,
              name: null,
            },
          ],
          modified: [],
          removed: [],
          next_cursor: 'c',
          has_more: false,
        }),
      )

      const { added } = await syncTransactions(ACCESS_TOKEN)

      expect(added[0]).not.toHaveProperty('category')
      expect(added[0]?.name).toBe('Starbucks')
    })

    it.each([0, PLAID_MAX_SYNC_COUNT + 1, 1.5, Number.NaN, -1])(
      'rejects count=%s with a RangeError and no request',
      async (count) => {
        const error = await rejectionOf(() => syncTransactions(ACCESS_TOKEN, { count }))

        expect(error).toBeInstanceOf(RangeError)
        expect(String(error)).toContain('count must be an integer from 1 to 500')
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it.each([
      [
        'removed, next_cursor or has_more is missing',
        { added: [], modified: [], removed: [], has_more: false },
      ],
      ['added is not an array', { modified: [], removed: [], next_cursor: 'c', has_more: false }],
      [
        'a transaction lacks transaction_id, account_id, amount or date',
        {
          added: [{ ...plaidTransaction, amount: '12.50' }],
          modified: [],
          removed: [],
          next_cursor: 'c',
          has_more: false,
        },
      ],
      [
        'a transaction is not an object',
        { added: [], modified: [null], removed: [], next_cursor: 'c', has_more: false },
      ],
      [
        'a removed entry lacks transaction_id',
        { added: [], modified: [], removed: [{}], next_cursor: 'c', has_more: false },
      ],
    ])('throws PlaidApiError when %s', async (what, body) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, body))

      const error = await plaidErrorOf(() => syncTransactions(ACCESS_TOKEN))

      expect(error.operation).toBe('transactionsSync')
      expect(error.message).toContain(what)
    })

    it('surfaces TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION as the error code', async () => {
      mockFetch.mockResolvedValueOnce(
        plaidError(400, {
          error_type: 'TRANSACTIONS_ERROR',
          error_code: 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION',
        }),
      )

      const error = await plaidErrorOf(() => syncTransactions(ACCESS_TOKEN, { cursor: 'c2' }))

      expect(error.code).toBe('TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION')
    })
  })

  describe('removeConnection', () => {
    it('removes the item and resolves undefined', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-remove' }))

      await expect(removeConnection(ACCESS_TOKEN)).resolves.toBeUndefined()

      expect(onlyRequest()).toMatchObject({
        url: 'https://sandbox.plaid.com/item/remove',
        body: { access_token: ACCESS_TOKEN },
      })
    })

    it('rejects when Plaid refuses', async () => {
      mockFetch.mockResolvedValueOnce(
        plaidError(400, { error_type: 'INVALID_INPUT', error_code: 'INVALID_ACCESS_TOKEN' }),
      )

      const error = await plaidErrorOf(() => removeConnection(ACCESS_TOKEN))

      expect(error.code).toBe('INVALID_ACCESS_TOKEN')
    })
  })

  describe('bonding', () => {
    it('implements the core interface and works through the core delegates', async () => {
      expect(provider.name).toBe('plaid')
      core.setProvider(provider)
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { accounts: [plaidCheckingAccount] }))

      const accounts = await core.getAccounts(ACCESS_TOKEN)

      expect(core.requireProvider()).toBe(provider)
      expect(accounts.map((account) => account.id)).toEqual([plaidCheckingAccount.account_id])
    })

    it('registers its secret definitions', () => {
      expect(bankConnectionsPlaidSecretDefinitions.map((definition) => definition.key)).toEqual([
        'PLAID_CLIENT_ID',
        'PLAID_SECRET',
        'PLAID_ENV',
        'PLAID_BASE_URL',
      ])
      expect(getSecretDefinition('PLAID_CLIENT_ID')?.required).toBe(true)
      expect(getSecretDefinition('PLAID_SECRET')?.required).toBe(true)
      expect(getSecretDefinition('PLAID_ENV')?.required).toBe(false)
      expect(getSecretDefinition('PLAID_BASE_URL')?.required).toBe(false)
    })
  })
})
