/**
 * Tests for the Clerk Backend API client (`src/client.ts`) over the shared
 * transport (`src/transport.ts`).
 *
 * The global `fetch` is mocked — no test ever touches the network.
 *
 * Covers:
 * - `hasSecretKey()`
 * - `getUser()`: exact request (secret key as bearer, `redirect: 'error'`,
 *   timeout signal), user narrowing, id encoding, 404 → `null`, empty id
 * - Errors: non-2xx → `ClerkApiError` (status, code, body, message) +
 *   `trackBondFailure` with a class-stable name, non-JSON bodies, 2xx bodies
 *   that are not a user, network failures, redirects refused
 * - Missing `CLERK_SECRET_KEY` → 503 `config.notConfigured` before any request
 * - `CLERK_BASE_URL` / `configureClerk({ baseUrl })` overrides, and the refusal
 *   of an insecure or credentialed base URL before the secret key is sent
 * - `listUsers()`, `clerkRequest()`, `updateUserMetadata()`, `banUser()`,
 *   `unbanUser()`, `deleteUser()`
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  banUser,
  CLERK_DEFAULT_BASE_URL,
  ClerkApiError,
  clerkRequest,
  configureClerk,
  deleteUser,
  getUser,
  hasSecretKey,
  listUsers,
  resetClerk,
  unbanUser,
  updateUserMetadata,
} from '../index.js'
import { state } from '../state.js'
import {
  BACKEND_BASE_URL,
  clearClerkEnv,
  clerkUserJson,
  type FetchMock,
  jsonResponse,
  requestAt,
  requestedUrls,
  restoreClerkEnv,
  SECRET_KEY,
  USER_ID,
} from './fixtures.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch: FetchMock = vi.fn()
const trackBondFailureMock = vi.mocked(trackBondFailure)

/** The user `clerkUserJson()` narrows to. */
const EXPECTED_USER = {
  id: USER_ID,
  email: 'ada@example.com',
  emailVerified: true,
  emailAddresses: [
    { id: 'idn_secondary', emailAddress: 'ada@old.example.com', verified: false },
    { id: 'idn_primary', emailAddress: 'ada@example.com', verified: true },
  ],
  username: 'ada',
  firstName: 'Ada',
  lastName: 'Lovelace',
  imageUrl: 'https://img.clerk.com/ada.png',
  externalId: 'ext-1',
  banned: false,
  locked: false,
  publicMetadata: { plan: 'pro' },
  privateMetadata: { stripeId: 'cus_1' },
  unsafeMetadata: {},
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  lastSignInAt: 1_700_000_200_000,
}

/** A Clerk JSON error body. */
const errorBody = (
  code: string,
  message: string,
  longMessage?: string,
): Record<string, unknown> => ({
  errors: [{ code, message, long_message: longMessage }],
  clerk_trace_id: 'trace_1',
})

/**
 * Seeds the provider's user cache, so a test can see a change drop it.
 * @param userId - The Clerk user id.
 */
const seedUserCache = (userId: string): void => {
  state.users.set(userId, { expiresAt: Number.MAX_SAFE_INTEGER, user: Promise.resolve(null) })
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  resetClerk()
  clearClerkEnv()
  process.env.CLERK_SECRET_KEY = SECRET_KEY
  mockFetch.mockImplementation(async () => jsonResponse(200, clerkUserJson()))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

afterAll(() => {
  resetClerk()
  restoreClerkEnv()
})

describe('hasSecretKey', () => {
  it('follows CLERK_SECRET_KEY and configureClerk, ignoring a blank value', () => {
    expect(hasSecretKey()).toBe(true)

    process.env.CLERK_SECRET_KEY = '  '
    expect(hasSecretKey()).toBe(false)

    delete process.env.CLERK_SECRET_KEY
    expect(hasSecretKey()).toBe(false)

    configureClerk({ secretKey: 'sk_live_' + 'configured' })
    expect(hasSecretKey()).toBe(true)
  })
})

describe('getUser', () => {
  it('sends GET /users/{id} with the secret key, refusing redirects, and narrows the user', async () => {
    const user = await getUser(USER_ID)

    expect(user).toStrictEqual(EXPECTED_USER)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const request = requestAt(mockFetch, 0)
    expect(request.url).toBe(`${CLERK_DEFAULT_BASE_URL}/users/${USER_ID}`)
    expect(request.init.method).toBe('GET')
    expect(request.init.redirect).toBe('error')
    expect(request.init.signal).toBeInstanceOf(AbortSignal)
    expect(request.init.body).toBeUndefined()
    expect(request.headers.get('authorization')).toBe(`Bearer ${SECRET_KEY}`)
    expect(request.headers.get('accept')).toBe('application/json')
    expect(request.headers.has('content-type')).toBe(false)
    expect(trackBondFailureMock).not.toHaveBeenCalled()
  })

  it('percent-encodes the user id so it cannot reach another endpoint', async () => {
    await getUser('user_1/../../organizations?x=1')

    expect(requestAt(mockFetch, 0).url).toBe(
      `${CLERK_DEFAULT_BASE_URL}/users/user_1%2F..%2F..%2Forganizations%3Fx%3D1`,
    )
  })

  it('narrows a sparse user: no primary email, odd fields dropped', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        id: USER_ID,
        primary_email_address_id: null,
        email_addresses: [{ id: 'idn_1' }, 'junk', { id: 'idn_2', email_address: 'a@b.co' }],
        username: '',
        banned: 'yes',
        public_metadata: [1],
        created_at: 'yesterday',
      }),
    )

    expect(await getUser(USER_ID)).toStrictEqual({
      id: USER_ID,
      email: undefined,
      emailVerified: false,
      emailAddresses: [{ id: 'idn_2', emailAddress: 'a@b.co', verified: false }],
      username: undefined,
      firstName: undefined,
      lastName: undefined,
      imageUrl: undefined,
      externalId: undefined,
      banned: false,
      locked: false,
      publicMetadata: {},
      privateMetadata: {},
      unsafeMetadata: {},
      createdAt: undefined,
      updatedAt: undefined,
      lastSignInAt: undefined,
    })
  })

  it('reports a banned user as banned', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, clerkUserJson({ banned: true, locked: true })),
    )

    expect(await getUser(USER_ID)).toMatchObject({ banned: true, locked: true })
  })

  it('returns null for an unknown user, without reporting a failure', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(404, errorBody('resource_not_found', 'not found', 'User not found')),
    )

    expect(await getUser('user_missing')).toBeNull()
    expect(trackBondFailureMock).not.toHaveBeenCalled()
  })

  it('returns null for an empty or non-string id without a request', async () => {
    expect(await getUser('')).toBeNull()
    expect(await getUser(undefined as unknown as string)).toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('maps a Clerk error response to ClerkApiError and reports it under a class-stable name', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        401,
        errorBody(
          'authentication_invalid',
          'Unauthorized',
          'The secret key for ada@example.com is invalid',
        ),
      ),
    )

    const error = await getUser(USER_ID).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ClerkApiError)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
      name: 'ClerkApiError',
      status: 401,
      code: 'authentication_invalid',
      body: {
        errors: [
          {
            code: 'authentication_invalid',
            message: 'Unauthorized',
            long_message: 'The secret key for ada@example.com is invalid',
          },
        ],
        clerk_trace_id: 'trace_1',
      },
    })
    expect((error as Error).message).toBe(
      'Clerk API error 401 (authentication_invalid): The secret key for ada@example.com is invalid',
    )
    // Not tagged for the API middleware: Clerk's status is about OUR request to Clerk.
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
    // Never the message: it can quote an email address or a user id.
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'getUser',
      error: { name: 'ClerkHttp401' },
    })
  })

  it('falls back to the short message, then the raw body, then a placeholder', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(429, errorBody('too_many_requests', 'Too many requests')),
    )
    await expect(getUser(USER_ID)).rejects.toThrow(
      'Clerk API error 429 (too_many_requests): Too many requests',
    )

    mockFetch.mockResolvedValueOnce(
      new Response(`<html>${'x'.repeat(600)}</html>`, { status: 502 }),
    )
    const gateway = await getUser(USER_ID).catch((caught: unknown) => caught)
    expect(gateway).toMatchObject({ status: 502, code: undefined, body: undefined })
    expect((gateway as Error).message).toBe(
      `Clerk API error 502: ${`<html>${'x'.repeat(600)}`.slice(0, 500)}`,
    )

    mockFetch.mockResolvedValueOnce(new Response('', { status: 500 }))
    await expect(getUser(USER_ID)).rejects.toThrow('Clerk API error 500: no response body')

    mockFetch.mockResolvedValueOnce(jsonResponse(503, { errors: [] }))
    await expect(getUser(USER_ID)).rejects.toThrow('Clerk API error 503: {"errors":[]}')

    expect(trackBondFailureMock.mock.calls.map(([args]) => args.error)).toStrictEqual([
      { name: 'ClerkHttp429' },
      { name: 'ClerkHttp502' },
      { name: 'ClerkHttp500' },
      { name: 'ClerkHttp503' },
    ])
  })

  it('rejects a 2xx body that is not a user object', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { object: 'user' }))

    await expect(getUser(USER_ID)).rejects.toMatchObject({
      name: 'ClerkApiError',
      status: 200,
      message: 'Clerk API error 200: the response is not a Clerk user object',
    })
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'getUser',
      error: { name: 'ClerkHttp200' },
    })
  })

  it('rejects with the fetch error on a network failure or a refused redirect, and reports it', async () => {
    const networkError = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(networkError)
    await expect(getUser(USER_ID)).rejects.toBe(networkError)

    // `redirect: 'error'` makes fetch itself reject when Clerk (or a proxy) redirects.
    const redirectError = new TypeError('fetch failed', { cause: new Error('unexpected redirect') })
    mockFetch.mockRejectedValueOnce(redirectError)
    await expect(getUser(USER_ID)).rejects.toBe(redirectError)

    expect(trackBondFailureMock).toHaveBeenCalledTimes(2)
    expect(trackBondFailureMock).toHaveBeenLastCalledWith({
      bond: 'external-auth-clerk',
      operation: 'getUser',
      error: { name: 'ClerkError' },
    })
  })

  it('throws config.notConfigured naming CLERK_SECRET_KEY without a request when no secret key is set', async () => {
    delete process.env.CLERK_SECRET_KEY

    const error = await getUser(USER_ID).catch((caught: unknown) => caught)

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(
      /^CLERK_SECRET_KEY is not set — Clerk user lookup and management is disabled\./,
    )
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'getUser',
      error: { name: 'ClerkNotConfigured' },
    })
  })

  it('reads the secret key lazily, on each call', async () => {
    delete process.env.CLERK_SECRET_KEY
    await expect(getUser(USER_ID)).rejects.toThrow(/CLERK_SECRET_KEY/)

    process.env.CLERK_SECRET_KEY = 'sk_test_later'
    await getUser(USER_ID)
    expect(requestAt(mockFetch, 0).headers.get('authorization')).toBe('Bearer sk_test_later')
  })

  it('prefers configureClerk({ secretKey }) over CLERK_SECRET_KEY', async () => {
    configureClerk({ secretKey: 'sk_live_' + 'configured' })
    await getUser(USER_ID)

    expect(requestAt(mockFetch, 0).headers.get('authorization')).toBe(
      'Bearer sk_live_' + 'configured',
    )
  })
})

describe('Backend API base URL', () => {
  it('sends requests to CLERK_BASE_URL, trailing slashes trimmed', async () => {
    process.env.CLERK_BASE_URL = 'https://clerk-broker.example.com/v1/'

    await getUser(USER_ID)

    expect(requestAt(mockFetch, 0).url).toBe(`https://clerk-broker.example.com/v1/users/${USER_ID}`)
  })

  it('prefers configureClerk({ baseUrl }) over CLERK_BASE_URL', async () => {
    process.env.CLERK_BASE_URL = 'https://env-broker.example.com/v1'
    configureClerk({ baseUrl: 'https://configured-broker.example.com/v1' })

    await getUser(USER_ID)

    expect(requestAt(mockFetch, 0).url).toBe(
      `https://configured-broker.example.com/v1/users/${USER_ID}`,
    )
  })

  it('accepts plain http to a local test double', async () => {
    process.env.CLERK_BASE_URL = 'http://localhost:9999/v1'

    await getUser(USER_ID)

    expect(requestAt(mockFetch, 0).url).toBe(`http://localhost:9999/v1/users/${USER_ID}`)
  })

  it.each([
    [
      'plain http to a public host',
      'http://clerk-broker.example.com/v1',
      /must be an https:\/\/ URL/,
    ],
    [
      'a credentialed URL',
      'https://' + 'admin:pw' + '@clerk-broker.example.com/v1',
      /must not contain a username or password/,
    ],
    ['a value that is not a URL', 'clerk-broker.example.com/v1', /is not a URL/],
  ])('refuses %s before the secret key is sent', async (_label, baseUrl, message) => {
    process.env.CLERK_BASE_URL = baseUrl

    const error = await getUser(USER_ID).catch((caught: unknown) => caught)

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(/^CLERK_BASE_URL /)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'getUser',
      error: { name: 'ClerkNotConfigured' },
    })
  })
})

describe('listUsers', () => {
  it('sends the filters as snake_case query parameters, arrays repeated, unset ones left out', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, [clerkUserJson()]))

    const users = await listUsers({
      emailAddress: ['ada@example.com', 'bob@example.com'],
      limit: 5,
      orderBy: '-created_at',
    })

    expect(users).toStrictEqual([EXPECTED_USER])
    const url = new URL(requestAt(mockFetch, 0).url)
    expect(`${url.origin}${url.pathname}`).toBe(`${BACKEND_BASE_URL}/users`)
    expect(url.searchParams.getAll('email_address')).toStrictEqual([
      'ada@example.com',
      'bob@example.com',
    ])
    expect(url.searchParams.get('limit')).toBe('5')
    expect(url.searchParams.get('order_by')).toBe('-created_at')
    expect([...url.searchParams.keys()].sort()).toStrictEqual([
      'email_address',
      'email_address',
      'limit',
      'order_by',
    ])
  })

  it('sends no query string without filters', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, []))

    expect(await listUsers()).toStrictEqual([])
    expect(requestedUrls(mockFetch)).toStrictEqual([`${BACKEND_BASE_URL}/users`])
  })

  it('reads a paginated { data } response and skips rows that are not users', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, { data: [clerkUserJson(), { nope: true }, null], total_count: 3 }),
    )

    expect(await listUsers({ query: 'ada' })).toStrictEqual([EXPECTED_USER])
  })

  it('rejects a response that is not a list', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { object: 'user' }))

    await expect(listUsers()).rejects.toMatchObject({
      name: 'ClerkApiError',
      message: 'Clerk API error 200: the response is not a list of Clerk users',
    })
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'listUsers',
      error: { name: 'ClerkHttp200' },
    })
  })
})

describe('clerkRequest', () => {
  it('sends any Backend API request with a JSON body and returns the parsed response', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { object: 'organization', id: 'org_1' }))

    const data = await clerkRequest('POST', 'organizations', {
      query: { include_members_count: true, tags: ['a', 'b'], skip: undefined },
      body: { name: 'Acme', created_by: USER_ID },
    })

    expect(data).toStrictEqual({ object: 'organization', id: 'org_1' })
    const request = requestAt(mockFetch, 0)
    expect(request.url).toBe(
      `${BACKEND_BASE_URL}/organizations?include_members_count=true&tags=a&tags=b`,
    )
    expect(request.init.method).toBe('POST')
    expect(request.init.redirect).toBe('error')
    expect(request.headers.get('content-type')).toBe('application/json')
    expect(request.headers.get('authorization')).toBe(`Bearer ${SECRET_KEY}`)
    expect(request.body).toStrictEqual({ name: 'Acme', created_by: USER_ID })
  })

  it('returns undefined for an empty or non-JSON 2xx body', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
    expect(await clerkRequest('POST', '/sessions/sess_1/revoke')).toBeUndefined()

    mockFetch.mockResolvedValueOnce(new Response('OK', { status: 200 }))
    expect(await clerkRequest('GET', '/health')).toBeUndefined()
  })

  it('maps an error to ClerkApiError reported as "request"', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(422, errorBody('form_param_missing', 'name is missing')),
    )

    await expect(clerkRequest('POST', '/organizations', { body: {} })).rejects.toMatchObject({
      status: 422,
      code: 'form_param_missing',
    })
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'request',
      error: { name: 'ClerkHttp422' },
    })
  })

  it('needs the secret key', async () => {
    delete process.env.CLERK_SECRET_KEY

    await expect(clerkRequest('GET', '/organizations')).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('user management', () => {
  it('updateUserMetadata PATCHes snake_case metadata and drops the cached lookup', async () => {
    seedUserCache(USER_ID)

    const user = await updateUserMetadata(USER_ID, {
      publicMetadata: { plan: 'pro' },
      privateMetadata: { stripeId: null },
    })

    expect(user).toStrictEqual(EXPECTED_USER)
    const request = requestAt(mockFetch, 0)
    expect(request.url).toBe(`${BACKEND_BASE_URL}/users/${USER_ID}/metadata`)
    expect(request.init.method).toBe('PATCH')
    expect(request.body).toStrictEqual({
      public_metadata: { plan: 'pro' },
      private_metadata: { stripeId: null },
    })
    expect(state.users.has(USER_ID)).toBe(false)
  })

  it('banUser and unbanUser POST to the user and return it', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, clerkUserJson({ banned: true })))
    expect(await banUser(USER_ID)).toMatchObject({ id: USER_ID, banned: true })

    mockFetch.mockResolvedValueOnce(jsonResponse(200, clerkUserJson({ banned: false })))
    expect(await unbanUser(USER_ID)).toMatchObject({ id: USER_ID, banned: false })

    expect(mockFetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toStrictEqual([
      [`${BACKEND_BASE_URL}/users/${USER_ID}/ban`, 'POST'],
      [`${BACKEND_BASE_URL}/users/${USER_ID}/unban`, 'POST'],
    ])
  })

  it('drops the cached lookup even when a change fails, and reports the failure', async () => {
    seedUserCache(USER_ID)
    mockFetch.mockResolvedValueOnce(jsonResponse(500, errorBody('internal', 'oops')))

    await expect(banUser(USER_ID)).rejects.toBeInstanceOf(ClerkApiError)
    expect(state.users.has(USER_ID)).toBe(false)
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'banUser',
      error: { name: 'ClerkHttp500' },
    })
  })

  it('refuses an empty user id with a TypeError instead of hitting the list endpoint', async () => {
    await expect(banUser('')).rejects.toThrow(TypeError)
    await expect(unbanUser('')).rejects.toThrow(TypeError)
    await expect(updateUserMetadata('', {})).rejects.toThrow('A Clerk user id is required')
    await expect(deleteUser('')).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('deleteUser returns true when Clerk deleted the user, false when there was none', async () => {
    seedUserCache(USER_ID)
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, { object: 'user', id: USER_ID, deleted: true }),
    )
    expect(await deleteUser(USER_ID)).toBe(true)
    expect(requestAt(mockFetch, 0).init.method).toBe('DELETE')
    expect(state.users.has(USER_ID)).toBe(false)

    mockFetch.mockResolvedValueOnce(jsonResponse(404, errorBody('resource_not_found', 'not found')))
    expect(await deleteUser('user_gone')).toBe(false)
    expect(trackBondFailureMock).not.toHaveBeenCalled()

    mockFetch.mockResolvedValueOnce(jsonResponse(403, errorBody('forbidden', 'nope')))
    await expect(deleteUser(USER_ID)).rejects.toMatchObject({ status: 403 })
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'deleteUser',
      error: { name: 'ClerkHttp403' },
    })
  })
})
