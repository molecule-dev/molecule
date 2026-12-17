/**
 * Tests for `@molecule/api-external-auth-auth0`: the Management API client.
 *
 * The global `fetch` is mocked — no test ever touches the network.
 *
 * Covers:
 * - `hasManagementApi` with/without the domain and each credential
 * - `getManagementClient` laziness (no validation or request until a call)
 * - `getAccessToken`: the exact client-credentials exchange, caching, shared
 *   in-flight exchange, expiry margin, audience and base-URL overrides
 * - `request`: URL, method, auth header, query, JSON body, empty responses,
 *   path validation, dropped token after a 401
 * - `getUser`: id encoding, normalization, 404 → null, ids that name no user
 * - Missing secrets → tagged config error; vendor 4xx/5xx → `Auth0ApiError` +
 *   `trackBondFailure`; network failure → `trackBondFailure`
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  Auth0ApiError,
  configureAuth0,
  getManagementClient,
  hasManagementApi,
  resetAuth0,
} from '../index.js'
import {
  DOMAIN,
  ENV_KEYS,
  type FetchMock,
  jsonResponse,
  requestAt,
  requestedUrls,
} from './fixtures.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch: FetchMock = vi.fn()
const trackBondFailureMock = vi.mocked(trackBondFailure)

const TOKEN_URL = `https://${DOMAIN}/oauth/token`
const API_URL = `https://${DOMAIN}/api/v2`
const CLIENT_SECRET = 'm2m-client-secret-value'

/** What the Management API answers for each `METHOD url` (query string excluded). */
type Routes = Record<string, () => Response>

const tokenResponse = (accessToken = 'mgmt-token-1'): Response =>
  jsonResponse(200, {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: 86_400,
    scope: 'read:users',
  })

/**
 * Makes the mocked `fetch` answer the token exchange with a fresh, numbered
 * token and every other request from `routes` (a 404 otherwise).
 */
const serve = (routes: Routes = {}): void => {
  let exchanges = 0
  mockFetch.mockImplementation(async (input, init) => {
    const url = String(input).split('?')[0]
    const route = `${init?.method ?? 'GET'} ${url}`
    if (route === `POST ${TOKEN_URL}`) return tokenResponse(`mgmt-token-${++exchanges}`)
    const handler = routes[route]
    return handler
      ? handler()
      : jsonResponse(404, { statusCode: 404, error: 'Not Found', message: `No route: ${route}` })
  })
}

const rejected = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )

const originalEnv: Record<string, string | undefined> = {}
for (const key of ENV_KEYS) originalEnv[key] = process.env[key]

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  resetAuth0()
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.AUTH0_DOMAIN = DOMAIN
  process.env.AUTH0_CLIENT_ID = 'm2m-client-id'
  process.env.AUTH0_CLIENT_SECRET = CLIENT_SECRET
  serve()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

describe('hasManagementApi', () => {
  it('is true with the domain and both credentials in the env', () => {
    expect(hasManagementApi()).toBe(true)
  })

  it.each(['AUTH0_DOMAIN', 'AUTH0_CLIENT_ID', 'AUTH0_CLIENT_SECRET'] as const)(
    'is false without %s',
    (key) => {
      delete process.env[key]

      expect(hasManagementApi()).toBe(false)
    },
  )

  it('is false when a credential is blank', () => {
    process.env.AUTH0_CLIENT_SECRET = '   '

    expect(hasManagementApi()).toBe(false)
  })

  it('is true when configured explicitly, and never makes a request', () => {
    for (const key of ENV_KEYS) delete process.env[key]
    configureAuth0({ domain: DOMAIN, clientId: 'cfg-client-id', clientSecret: 'cfg-secret' })

    expect(hasManagementApi()).toBe(true)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('getManagementClient', () => {
  it('returns one shared client with the three documented methods', () => {
    const client = getManagementClient()

    expect(getManagementClient()).toBe(client)
    expect(Object.keys(client).sort()).toEqual(['getAccessToken', 'getUser', 'request'])
  })

  it('validates nothing and requests nothing until a method is called', () => {
    for (const key of ENV_KEYS) delete process.env[key]

    expect(() => getManagementClient()).not.toThrow()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  describe('getAccessToken', () => {
    it('exchanges the client credentials at POST /oauth/token', async () => {
      const token = await getManagementClient().getAccessToken()

      expect(token).toBe('mgmt-token-1')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers, body } = requestAt(mockFetch, 0)
      expect(url).toBe('https://tenant.us.auth0.com/oauth/token')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.has('authorization')).toBe(false)
      expect(body).toEqual({
        grant_type: 'client_credentials',
        client_id: 'm2m-client-id',
        client_secret: 'm2m-client-secret-value',
        audience: 'https://tenant.us.auth0.com/api/v2/',
      })
      expect(trackBondFailureMock).not.toHaveBeenCalled()
    })

    it('reuses the token instead of exchanging again', async () => {
      const client = getManagementClient()

      await expect(client.getAccessToken()).resolves.toBe('mgmt-token-1')
      await expect(client.getAccessToken()).resolves.toBe('mgmt-token-1')
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('shares one exchange between calls that start together', async () => {
      const client = getManagementClient()

      const tokens = await Promise.all([
        client.getAccessToken(),
        client.getAccessToken(),
        client.getAccessToken(),
      ])

      expect(tokens).toEqual(['mgmt-token-1', 'mgmt-token-1', 'mgmt-token-1'])
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('exchanges again a minute before the token expires', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-17T12:00:00.000Z'))
      const client = getManagementClient()
      await client.getAccessToken()

      vi.advanceTimersByTime((86_400 - 60) * 1000 - 1)
      await expect(client.getAccessToken()).resolves.toBe('mgmt-token-1')

      vi.advanceTimersByTime(1)
      await expect(client.getAccessToken()).resolves.toBe('mgmt-token-2')
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it.each<[string, unknown]>([
      ['no expires_in', undefined],
      ['a non-numeric expires_in', '86400'],
      ['a lifetime shorter than the safety margin', 30],
    ])('does not reuse a token that came with %s', async (_case, expiresIn) => {
      // Built by hand: an `undefined` argument would select tokenResponse's default lifetime.
      mockFetch.mockImplementation(async () =>
        jsonResponse(200, { access_token: 'short-lived', expires_in: expiresIn }),
      )
      const client = getManagementClient()

      await expect(client.getAccessToken()).resolves.toBe('short-lived')
      await client.getAccessToken()

      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['AUTH0_DOMAIN', 'https://auth0.com/docs/get-started/applications/application-settings'],
      [
        'AUTH0_CLIENT_ID',
        'https://auth0.com/docs/secure/tokens/access-tokens/management-api-access-tokens',
      ],
      [
        'AUTH0_CLIENT_SECRET',
        'https://auth0.com/docs/secure/tokens/access-tokens/management-api-access-tokens',
      ],
    ] as const)(
      'throws the tagged config error naming %s when it is missing',
      async (key, helpUrl) => {
        delete process.env[key]

        const error = await rejected(getManagementClient().getAccessToken())

        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        const { message } = error as Error
        expect(message).toContain(`${key} is not set — the Auth0 Management API is disabled.`)
        expect(message).toContain(helpUrl)
        expect(mockFetch).not.toHaveBeenCalled()
        expect(trackBondFailureMock).not.toHaveBeenCalled()
      },
    )

    it('throws Auth0ApiError and reports it when Auth0 refuses the credentials', async () => {
      mockFetch.mockImplementation(async () =>
        jsonResponse(401, { error: 'access_denied', error_description: 'Unauthorized' }),
      )

      const error = await rejected(getManagementClient().getAccessToken())

      expect(error).toBeInstanceOf(Auth0ApiError)
      expect(error).toMatchObject({
        name: 'Auth0ApiError',
        status: 401,
        code: 'access_denied',
        message: 'Auth0 API error 401 (access_denied): Unauthorized',
        body: { error: 'access_denied', error_description: 'Unauthorized' },
      })
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect((error as Error).message).not.toContain(CLIENT_SECRET)
      expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
      expect(trackBondFailureMock).toHaveBeenCalledWith({
        bond: 'external-auth-auth0',
        operation: 'getManagementToken',
        error: { name: 'Auth0Http401' },
        detail: 'access_denied',
      })
    })

    it.each<[string, unknown]>([
      ['no access_token', { token_type: 'Bearer', expires_in: 86_400 }],
      ['an empty access_token', { access_token: '', expires_in: 86_400 }],
      ['a non-string access_token', { access_token: 12345 }],
      ['a non-object body', 'ok'],
    ])('throws Auth0ApiError and reports it for a 200 with %s', async (_case, body) => {
      mockFetch.mockImplementation(async () => jsonResponse(200, body))

      const error = await rejected(getManagementClient().getAccessToken())

      expect(error).toBeInstanceOf(Auth0ApiError)
      expect(error).toMatchObject({
        status: 200,
        code: 'invalid_response',
        message: 'Auth0 API error 200 (invalid_response): the token response has no access_token',
      })
      expect(trackBondFailureMock).toHaveBeenCalledWith({
        bond: 'external-auth-auth0',
        operation: 'getManagementToken',
        error: { name: 'Auth0Http200' },
        detail: 'invalid_response',
      })
    })

    it('reports and rethrows a network failure, and tries again next time', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(failure)
      const client = getManagementClient()

      await expect(client.getAccessToken()).rejects.toBe(failure)
      expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
      expect(trackBondFailureMock).toHaveBeenCalledWith({
        bond: 'external-auth-auth0',
        operation: 'getManagementToken',
        error: { name: 'Auth0Error' },
      })

      await expect(client.getAccessToken()).resolves.toBe('mgmt-token-1')
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('requests the configured Management API audience (custom domains)', async () => {
      process.env.AUTH0_DOMAIN = 'login.example.com'
      configureAuth0({ managementAudience: 'https://tenant.us.auth0.com/api/v2/' })
      mockFetch.mockImplementation(async () => tokenResponse())

      await getManagementClient().getAccessToken()

      const { url, body } = requestAt(mockFetch, 0)
      expect(url).toBe('https://login.example.com/oauth/token')
      expect(body).toMatchObject({ audience: 'https://tenant.us.auth0.com/api/v2/' })
    })

    it('sends the exchange to AUTH0_BASE_URL while the audience stays the domain', async () => {
      process.env.AUTH0_BASE_URL = 'https://auth0-proxy.example.com/'
      mockFetch.mockImplementation(async () => tokenResponse())

      await getManagementClient().getAccessToken()

      const { url, body } = requestAt(mockFetch, 0)
      expect(url).toBe('https://auth0-proxy.example.com/oauth/token')
      expect(body).toMatchObject({ audience: 'https://tenant.us.auth0.com/api/v2/' })
    })

    it('exchanges again when the credentials change (env is read on each call)', async () => {
      const client = getManagementClient()
      await client.getAccessToken()

      process.env.AUTH0_CLIENT_ID = 'another-client-id'
      await expect(client.getAccessToken()).resolves.toBe('mgmt-token-2')

      expect(requestAt(mockFetch, 1).body).toMatchObject({ client_id: 'another-client-id' })
    })

    it('prefers credentials from configureAuth0 and drops the token cached before it', async () => {
      const client = getManagementClient()
      await client.getAccessToken()

      configureAuth0({ clientId: 'cfg-client-id', clientSecret: 'cfg-secret' })
      await client.getAccessToken()

      expect(requestAt(mockFetch, 1).body).toMatchObject({
        client_id: 'cfg-client-id',
        client_secret: 'cfg-secret',
      })
    })

    it('is forgotten by resetAuth0', async () => {
      const client = getManagementClient()
      await client.getAccessToken()

      resetAuth0()

      await expect(client.getAccessToken()).resolves.toBe('mgmt-token-2')
    })
  })

  describe('request', () => {
    it('GETs /api/v2 with the bearer token and query parameters', async () => {
      const users = [{ user_id: 'auth0|abc', email: 'ada@example.com' }]
      serve({ [`GET ${API_URL}/users`]: () => jsonResponse(200, users) })

      const result = await getManagementClient().request('/users', {
        query: {
          q: 'email:"ada@example.com"',
          per_page: 5,
          include_totals: false,
          page: undefined,
        },
      })

      expect(result).toEqual(users)
      expect(requestedUrls(mockFetch)).toEqual([
        'https://tenant.us.auth0.com/oauth/token',
        'https://tenant.us.auth0.com/api/v2/users?q=email%3A%22ada%40example.com%22&per_page=5&include_totals=false',
      ])
      const { init, headers } = requestAt(mockFetch, 1)
      expect(init.method).toBe('GET')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(init.body).toBeUndefined()
      expect(headers.get('authorization')).toBe('Bearer mgmt-token-1')
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.has('content-type')).toBe(false)
      expect(trackBondFailureMock).not.toHaveBeenCalled()
    })

    it('sends a JSON body with the given method', async () => {
      serve({
        [`PATCH ${API_URL}/users/auth0%7Cabc`]: () =>
          jsonResponse(200, { user_id: 'auth0|abc', app_metadata: { plan: 'pro' } }),
      })

      const result = await getManagementClient().request('/users/auth0%7Cabc', {
        method: 'PATCH',
        body: { app_metadata: { plan: 'pro' } },
      })

      expect(result).toEqual({ user_id: 'auth0|abc', app_metadata: { plan: 'pro' } })
      const { url, init, headers, body } = requestAt(mockFetch, 1)
      expect(url).toBe('https://tenant.us.auth0.com/api/v2/users/auth0%7Cabc')
      expect(init.method).toBe('PATCH')
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('authorization')).toBe('Bearer mgmt-token-1')
      expect(body).toEqual({ app_metadata: { plan: 'pro' } })
    })

    it('resolves undefined for an empty (204) response', async () => {
      serve({ [`DELETE ${API_URL}/users/auth0%7Cabc`]: () => new Response(null, { status: 204 }) })

      await expect(
        getManagementClient().request('/users/auth0%7Cabc', { method: 'DELETE' }),
      ).resolves.toBeUndefined()
    })

    it('reuses one token across requests', async () => {
      serve({ [`GET ${API_URL}/roles`]: () => jsonResponse(200, []) })
      const client = getManagementClient()

      await client.request('/roles')
      await client.request('/roles')

      expect(requestedUrls(mockFetch)).toEqual([TOKEN_URL, `${API_URL}/roles`, `${API_URL}/roles`])
    })

    it('calls the API under AUTH0_BASE_URL, keeping its path', async () => {
      process.env.AUTH0_BASE_URL = 'https://auth0-proxy.example.com/tenant/'
      mockFetch.mockImplementation(async (input) =>
        String(input).endsWith('/oauth/token') ? tokenResponse() : jsonResponse(200, []),
      )

      await getManagementClient().request('/roles')

      expect(requestedUrls(mockFetch)).toEqual([
        'https://auth0-proxy.example.com/tenant/oauth/token',
        'https://auth0-proxy.example.com/tenant/api/v2/roles',
      ])
    })

    it('throws Auth0ApiError and reports it for a Management API 4xx', async () => {
      const body = {
        statusCode: 403,
        error: 'Forbidden',
        message: 'Insufficient scope, expected any of: read:users',
        errorCode: 'insufficient_scope',
      }
      serve({ [`GET ${API_URL}/users`]: () => jsonResponse(403, body) })

      const error = await rejected(getManagementClient().request('/users'))

      expect(error).toBeInstanceOf(Auth0ApiError)
      expect(error).toMatchObject({
        status: 403,
        code: 'insufficient_scope',
        message:
          'Auth0 API error 403 (insufficient_scope): Insufficient scope, expected any of: read:users',
        body,
      })
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
      expect(trackBondFailureMock).toHaveBeenCalledWith({
        bond: 'external-auth-auth0',
        operation: 'managementRequest',
        error: { name: 'Auth0Http403' },
        detail: 'insufficient_scope',
      })
    })

    it('does not mistake the status text of a Management API error for its code', async () => {
      serve({
        [`GET ${API_URL}/users`]: () =>
          jsonResponse(500, { statusCode: 500, error: 'Internal Server Error', message: 'Oops' }),
      })

      const error = await rejected(getManagementClient().request('/users'))

      expect(error).toMatchObject({
        status: 500,
        code: undefined,
        message: 'Auth0 API error 500: Oops',
      })
      expect(trackBondFailureMock).toHaveBeenCalledWith({
        bond: 'external-auth-auth0',
        operation: 'managementRequest',
        error: { name: 'Auth0Http500' },
      })
    })

    it('drops the cached token after a 401, so the next request exchanges a new one', async () => {
      let calls = 0
      serve({
        [`GET ${API_URL}/users`]: () =>
          ++calls === 1
            ? jsonResponse(401, {
                statusCode: 401,
                error: 'Unauthorized',
                message: 'Expired token',
              })
            : jsonResponse(200, []),
      })
      const client = getManagementClient()

      await expect(client.request('/users')).rejects.toBeInstanceOf(Auth0ApiError)
      await expect(client.request('/users')).resolves.toEqual([])

      expect(requestedUrls(mockFetch)).toEqual([
        TOKEN_URL,
        `${API_URL}/users`,
        TOKEN_URL,
        `${API_URL}/users`,
      ])
      expect(requestAt(mockFetch, 3).headers.get('authorization')).toBe('Bearer mgmt-token-2')
    })

    it('reports and rethrows a network failure', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockImplementation(async (input) => {
        if (String(input) === TOKEN_URL) return tokenResponse()
        throw failure
      })

      await expect(getManagementClient().request('/users')).rejects.toBe(failure)
      expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
      expect(trackBondFailureMock).toHaveBeenCalledWith({
        bond: 'external-auth-auth0',
        operation: 'managementRequest',
        error: { name: 'Auth0Error' },
      })
    })

    it('reports a failed token exchange once, as the exchange', async () => {
      mockFetch.mockImplementation(async () =>
        jsonResponse(403, {
          error: 'access_denied',
          error_description: 'Client is not authorized',
        }),
      )

      await expect(getManagementClient().request('/users')).rejects.toBeInstanceOf(Auth0ApiError)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
      expect(trackBondFailureMock).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'getManagementToken' }),
      )
    })

    it.each([
      ['has no leading slash', 'users'],
      ['is empty', ''],
      ['is an absolute URL', 'https://evil.example.com/api/v2/users'],
      ['carries a query string', '/users?q=email:ada'],
      ['carries a fragment', '/users#top'],
      ['climbs out of /api/v2', '/users/../../oauth/token'],
      ['climbs out with backslashes', '/users\\..\\..\\oauth\\token'],
      ['ends in a dot segment', '/users/..'],
      ['has an unencoded space', '/users/auth0|a b'],
    ])('throws a TypeError before any request when the path %s', async (_case, path) => {
      const error = await rejected(getManagementClient().request(path))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain('must be a plain path below /api/v2')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailureMock).not.toHaveBeenCalled()
    })

    it('throws the tagged config error when the credentials are missing', async () => {
      delete process.env.AUTH0_CLIENT_SECRET

      await expect(getManagementClient().request('/users')).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getUser', () => {
    const raw = {
      user_id: 'auth0|6553da60a54af58e29493993',
      email: 'ada@example.com',
      email_verified: true,
      name: 'Ada Lovelace',
      picture: 'https://cdn.example.com/ada.png',
      blocked: false,
      app_metadata: { plan: 'pro' },
      identities: [{ provider: 'auth0', connection: 'Username-Password-Authentication' }],
    }
    const userUrl = `${API_URL}/users/auth0%7C6553da60a54af58e29493993`

    it('GETs /api/v2/users/{id} with the id percent-encoded and normalizes the profile', async () => {
      serve({ [`GET ${userUrl}`]: () => jsonResponse(200, raw) })

      const user = await getManagementClient().getUser('auth0|6553da60a54af58e29493993')

      expect(user).toStrictEqual({
        userId: 'auth0|6553da60a54af58e29493993',
        email: 'ada@example.com',
        emailVerified: true,
        name: 'Ada Lovelace',
        picture: 'https://cdn.example.com/ada.png',
        blocked: false,
        raw,
      })
      expect(requestedUrls(mockFetch)).toEqual([
        'https://tenant.us.auth0.com/oauth/token',
        'https://tenant.us.auth0.com/api/v2/users/auth0%7C6553da60a54af58e29493993',
      ])
      const { init, headers } = requestAt(mockFetch, 1)
      expect(init.method).toBe('GET')
      expect(init.body).toBeUndefined()
      expect(headers.get('authorization')).toBe('Bearer mgmt-token-1')
    })

    it('encodes every character of the id that would change the path', async () => {
      const id = 'samlp|corp/sso|ada lovelace?#@example.com'
      mockFetch.mockImplementation(async (input) =>
        String(input) === TOKEN_URL ? tokenResponse() : jsonResponse(200, { user_id: id }),
      )

      await expect(getManagementClient().getUser(`  ${id}  `)).resolves.toMatchObject({
        userId: id,
      })
      expect(requestedUrls(mockFetch)[1]).toBe(
        'https://tenant.us.auth0.com/api/v2/users/samlp%7Ccorp%2Fsso%7Cada%20lovelace%3F%23%40example.com',
      )
    })

    it('leaves fields the profile lacks, or mistypes, undefined', async () => {
      const sparse = { user_id: 'auth0|sparse', email: null, email_verified: 'yes', blocked: 1 }
      serve({ [`GET ${API_URL}/users/auth0%7Csparse`]: () => jsonResponse(200, sparse) })

      await expect(getManagementClient().getUser('auth0|sparse')).resolves.toStrictEqual({
        userId: 'auth0|sparse',
        email: undefined,
        emailVerified: undefined,
        name: undefined,
        picture: undefined,
        blocked: undefined,
        raw: sparse,
      })
    })

    it('resolves null for a user that does not exist, without reporting a failure', async () => {
      serve({
        [`GET ${userUrl}`]: () =>
          jsonResponse(404, {
            statusCode: 404,
            error: 'Not Found',
            message: 'The user does not exist.',
            errorCode: 'inexistent_user',
          }),
      })

      await expect(
        getManagementClient().getUser('auth0|6553da60a54af58e29493993'),
      ).resolves.toBeNull()
      expect(trackBondFailureMock).not.toHaveBeenCalled()
    })

    it.each([
      ['an empty id', ''],
      ['a blank id', '   '],
      ['a "." id', '.'],
      ['a ".." id', '..'],
      ['an id with a lone surrogate', `auth0|${String.fromCharCode(0xd800)}`],
      ['an id that is not a string', undefined as unknown as string],
    ])('resolves null for %s without calling Auth0', async (_case, id) => {
      await expect(getManagementClient().getUser(id)).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each<[string, unknown]>([
      ['a list of users', [raw]],
      ['an object without user_id', { email: 'ada@example.com' }],
      ['an empty body', undefined],
    ])('throws Auth0ApiError and reports it for a 200 with %s', async (_case, body) => {
      serve({
        [`GET ${userUrl}`]: () =>
          body === undefined ? new Response('', { status: 200 }) : jsonResponse(200, body),
      })

      const error = await rejected(getManagementClient().getUser(raw.user_id))

      expect(error).toBeInstanceOf(Auth0ApiError)
      expect(error).toMatchObject({ status: 200, code: 'invalid_response' })
      expect(trackBondFailureMock).toHaveBeenCalledWith({
        bond: 'external-auth-auth0',
        operation: 'getUser',
        error: { name: 'Auth0Http200' },
        detail: 'invalid_response',
      })
    })

    it('throws Auth0ApiError and reports it for a 429', async () => {
      serve({
        [`GET ${userUrl}`]: () =>
          jsonResponse(429, {
            statusCode: 429,
            error: 'Too Many Requests',
            message: 'Global limit has been reached',
            errorCode: 'too_many_requests',
          }),
      })

      const error = await rejected(getManagementClient().getUser(raw.user_id))

      expect(error).toBeInstanceOf(Auth0ApiError)
      expect(error).toMatchObject({ status: 429, code: 'too_many_requests' })
      expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
      expect(trackBondFailureMock).toHaveBeenCalledWith({
        bond: 'external-auth-auth0',
        operation: 'getUser',
        error: { name: 'Auth0Http429' },
        detail: 'too_many_requests',
      })
    })

    it('throws the tagged config error before looking at the id', async () => {
      delete process.env.AUTH0_CLIENT_ID

      await expect(getManagementClient().getUser('')).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
