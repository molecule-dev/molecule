/**
 * Tests for the exported `provider` (the `@molecule/api-external-auth`
 * contract), `configureClerk()` / `resetClerk()`, the secret definitions and
 * the package barrel.
 *
 * The global `fetch` is mocked and every token is signed with a real RSA key
 * generated with `node:crypto` — no test ever touches the network.
 *
 * Covers:
 * - Contract conformance, and wiring through `setProvider()` /
 *   `verifyUserToken()` of `@molecule/api-external-auth`
 * - No-secret tier: `{ userId, email: undefined }` from the publishable key
 *   alone, the token's `email` claim when present, no Backend API call
 * - Connected tier: the primary email from `GET /users/{id}`, cached per user
 *   for the token lifetime, shared between parallel calls, refetched after
 *   the TTL; deleted or banned users rejected; a failed lookup degrades to
 *   the verified id without caching the failure; a ban drops the cache
 * - Bad tokens → `null`; missing config → 503 `config.notConfigured`
 * - `configureClerk()` merges and drops caches; `resetClerk()` returns to env
 * - Secret definitions registered with `@molecule/api-secrets`
 * - Internal modules stay out of the barrel
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import {
  type ExternalAuthProvider,
  setProvider,
  verifyUserToken,
} from '@molecule/api-external-auth'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'
import {
  banUser,
  CLERK_USER_CACHE_TTL_MS,
  configureClerk,
  externalAuthClerkSecretDefinitions,
  provider,
  resetClerk,
} from '../index.js'
import { state } from '../state.js'
import {
  APP_ORIGIN,
  BACKEND_BASE_URL,
  clearClerkEnv,
  clerkUserJson,
  FAPI_JWKS_URL,
  type FetchMock,
  jsonResponse,
  jwksResponse,
  makeKey,
  PUBLISHABLE_KEY,
  publishableKeyFor,
  requestedUrls,
  restoreClerkEnv,
  SECRET_KEY,
  sessionClaims,
  signToken,
  USER_ID,
} from './fixtures.js'

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }),
}))

const mockFetch: FetchMock = vi.fn()
const trackBondFailureMock = vi.mocked(trackBondFailure)

const signingKey = makeKey('key-current')

/** A fixed point in time, in milliseconds since the Unix epoch. */
const T0 = 1_750_000_000_000

const USER_URL = `${BACKEND_BASE_URL}/users/${USER_ID}`

/**
 * Signs a session token with the instance key.
 * @param overrides - Claims to add, replace or (with `undefined`) remove.
 * @returns The token.
 */
const token = (overrides: Record<string, unknown> = {}): string =>
  signToken(signingKey, sessionClaims(overrides))

/**
 * Answers any Frontend API JWKS URL with the instance key and the user endpoint with this response.
 * @param userResponse - Builds the response to `GET /users/{id}`.
 */
const serve = (userResponse: () => Response = () => jsonResponse(200, clerkUserJson())): void => {
  mockFetch.mockImplementation(async (input) => {
    const url = String(input)
    if (url.endsWith('/.well-known/jwks.json')) return jwksResponse(signingKey)
    if (url.startsWith(`${BACKEND_BASE_URL}/users/`)) return userResponse()
    throw new Error(`unexpected request to ${url}`)
  })
}

/**
 * How many requests went to a URL.
 * @param url - The URL.
 * @returns The count.
 */
const callsTo = (url: string): number =>
  requestedUrls(mockFetch).filter((called) => called === url).length

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  resetClerk()
  clearClerkEnv()
  process.env.CLERK_PUBLISHABLE_KEY = PUBLISHABLE_KEY
  serve()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

afterAll(() => {
  resetClerk()
  restoreClerkEnv()
})

describe('provider (ExternalAuthProvider conformance)', () => {
  it('satisfies the @molecule/api-external-auth contract', () => {
    // Type-level conformance (a compile error here is a broken contract) + shape.
    const conforming: ExternalAuthProvider = provider
    expect(Object.keys(conforming)).toStrictEqual(['verifyUserToken'])
    expect(typeof conforming.verifyUserToken).toBe('function')
  })

  it('verifies through setProvider() + verifyUserToken() of @molecule/api-external-auth', async () => {
    setProvider(provider)

    expect(await verifyUserToken(token())).toStrictEqual({ userId: USER_ID, email: undefined })
    expect(await verifyUserToken('not-a-token')).toBeNull()
  })
})

describe('provider.verifyUserToken — no secret key', () => {
  it('returns the verified user id from the publishable key alone, with no Backend API call', async () => {
    expect(await provider.verifyUserToken(token())).toStrictEqual({
      userId: USER_ID,
      email: undefined,
    })
    expect(requestedUrls(mockFetch)).toStrictEqual([FAPI_JWKS_URL])
  })

  it("returns the token's email claim when the instance adds one", async () => {
    expect(await provider.verifyUserToken(token({ email: 'ada@example.com' }))).toStrictEqual({
      userId: USER_ID,
      email: 'ada@example.com',
    })
  })

  it.each([
    ['an empty token', ''],
    ['garbage', 'garbage'],
  ])('returns null for %s', async (_label, value) => {
    expect(await provider.verifyUserToken(value)).toBeNull()
  })

  it('returns null for an expired token, a foreign issuer or an unlisted origin', async () => {
    configureClerk({ authorizedParties: [APP_ORIGIN] })

    expect(await provider.verifyUserToken(token({ exp: Math.floor(T0 / 1000) - 60 }))).toBeNull()
    expect(await provider.verifyUserToken(token({ iss: 'https://clerk.other.dev' }))).toBeNull()
    expect(await provider.verifyUserToken(token({ azp: 'https://evil.example.com' }))).toBeNull()
    expect(await provider.verifyUserToken(token())).not.toBeNull()
  })

  it('throws config.notConfigured when nothing is configured', async () => {
    delete process.env.CLERK_PUBLISHABLE_KEY

    await expect(provider.verifyUserToken(token())).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
    })
  })
})

describe('provider.verifyUserToken — secret key connected', () => {
  beforeEach(() => {
    process.env.CLERK_SECRET_KEY = SECRET_KEY
  })

  it("returns the user's primary email from the Backend API", async () => {
    expect(await provider.verifyUserToken(token())).toStrictEqual({
      userId: USER_ID,
      email: 'ada@example.com',
    })
    expect(requestedUrls(mockFetch)).toStrictEqual([FAPI_JWKS_URL, USER_URL])
  })

  it('skips the lookup when the token already carries the email', async () => {
    expect(await provider.verifyUserToken(token({ email: 'claim@example.com' }))).toStrictEqual({
      userId: USER_ID,
      email: 'claim@example.com',
    })
    expect(callsTo(USER_URL)).toBe(0)
  })

  it('caches the lookup per user for the token lifetime, then asks again', async () => {
    await provider.verifyUserToken(token())
    vi.setSystemTime(T0 + CLERK_USER_CACHE_TTL_MS - 1)
    await provider.verifyUserToken(token())
    expect(callsTo(USER_URL)).toBe(1)

    vi.setSystemTime(T0 + CLERK_USER_CACHE_TTL_MS)
    await provider.verifyUserToken(token())
    expect(callsTo(USER_URL)).toBe(2)
  })

  it('shares one lookup between the parallel calls of a page load', async () => {
    const users = await Promise.all([
      provider.verifyUserToken(token()),
      provider.verifyUserToken(token()),
      provider.verifyUserToken(token()),
    ])

    expect(users).toStrictEqual(Array(3).fill({ userId: USER_ID, email: 'ada@example.com' }))
    expect(callsTo(USER_URL)).toBe(1)
  })

  it('returns no email for a user without a primary email address', async () => {
    serve(() => jsonResponse(200, clerkUserJson({ primary_email_address_id: null })))

    expect(await provider.verifyUserToken(token())).toStrictEqual({
      userId: USER_ID,
      email: undefined,
    })
  })

  it('rejects the token of a user Clerk reports as banned', async () => {
    serve(() => jsonResponse(200, clerkUserJson({ banned: true })))

    expect(await provider.verifyUserToken(token())).toBeNull()
  })

  it('rejects the token of a user Clerk reports as deleted (404)', async () => {
    serve(() =>
      jsonResponse(404, { errors: [{ code: 'resource_not_found', message: 'not found' }] }),
    )

    expect(await provider.verifyUserToken(token())).toBeNull()
    expect(trackBondFailureMock).not.toHaveBeenCalled()
  })

  it('returns the verified id without an email when the lookup fails, and does not cache the failure', async () => {
    serve(() => jsonResponse(500, { errors: [{ code: 'internal', message: 'down' }] }))

    expect(await provider.verifyUserToken(token())).toStrictEqual({
      userId: USER_ID,
      email: undefined,
    })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toMatch(/Clerk user lookup failed/)
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'getUser',
      error: { name: 'ClerkHttp500' },
    })
    expect(state.users.has(USER_ID)).toBe(false)

    serve()
    expect(await provider.verifyUserToken(token())).toStrictEqual({
      userId: USER_ID,
      email: 'ada@example.com',
    })
    expect(callsTo(USER_URL)).toBe(2)
  })

  it('degrades the same way on a network failure', async () => {
    mockFetch.mockImplementation(async (input) => {
      if (String(input) === FAPI_JWKS_URL) return jwksResponse(signingKey)
      throw new TypeError('fetch failed')
    })

    expect(await provider.verifyUserToken(token())).toStrictEqual({
      userId: USER_ID,
      email: undefined,
    })
  })

  it('sees a ban at once: banUser() drops the cached lookup', async () => {
    expect(await provider.verifyUserToken(token())).not.toBeNull()

    serve(() => jsonResponse(200, clerkUserJson({ banned: true })))
    await banUser(USER_ID)

    expect(await provider.verifyUserToken(token())).toBeNull()
  })

  it('keeps at most 1000 cached users, dropping the oldest', async () => {
    for (let index = 0; index < 1000; index += 1) {
      state.users.set(`user_seed${index}`, {
        expiresAt: Number.MAX_SAFE_INTEGER,
        user: Promise.resolve(null),
      })
    }

    await provider.verifyUserToken(token())

    expect(state.users.size).toBe(1000)
    expect(state.users.has('user_seed0')).toBe(false)
    expect(state.users.has(USER_ID)).toBe(true)
  })
})

describe('configureClerk / resetClerk', () => {
  it('merges settings and drops the cached keys and users', async () => {
    process.env.CLERK_SECRET_KEY = SECRET_KEY
    await provider.verifyUserToken(token())
    expect(state.jwks.size).toBe(1)
    expect(state.users.size).toBe(1)

    configureClerk({ authorizedParties: [APP_ORIGIN] })
    expect(state.jwks.size).toBe(0)
    expect(state.users.size).toBe(0)

    configureClerk({ acceptPendingSessions: true })
    expect(state.settings).toStrictEqual({
      authorizedParties: [APP_ORIGIN],
      acceptPendingSessions: true,
    })
  })

  it('lets configured settings win over env until resetClerk()', async () => {
    // Same signing key, but the configured key names another instance: its issuer does not match.
    configureClerk({ publishableKey: publishableKeyFor('clerk.other.dev') })
    expect(await provider.verifyUserToken(token())).toBeNull()
    expect(requestedUrls(mockFetch)).toStrictEqual([
      'https://clerk.other.dev/.well-known/jwks.json',
    ])

    resetClerk()
    expect(state.settings).toStrictEqual({})
    expect(await provider.verifyUserToken(token())).not.toBeNull()
  })
})

describe('secret definitions', () => {
  it('registers every Clerk setting, with only the public publishable key required', () => {
    expect(
      externalAuthClerkSecretDefinitions.map(({ key, required }) => [key, required]),
    ).toStrictEqual([
      ['CLERK_PUBLISHABLE_KEY', true],
      ['CLERK_SECRET_KEY', false],
      ['CLERK_JWKS_URL', false],
      ['CLERK_BASE_URL', false],
    ])
    for (const definition of externalAuthClerkSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toStrictEqual(definition)
    }
  })

  it('names the missing key in the not-configured error, with where to get it', async () => {
    delete process.env.CLERK_PUBLISHABLE_KEY

    await expect(provider.verifyUserToken(token())).rejects.toThrow(
      /CLERK_PUBLISHABLE_KEY is not set .*Clerk Dashboard → API keys.*https:\/\/dashboard\.clerk\.com/,
    )
  })
})

describe('package barrel', () => {
  it('exports the public API and keeps the internals private', () => {
    for (const name of [
      'provider',
      'verifySessionToken',
      'configureClerk',
      'resetClerk',
      'hasSecretKey',
      'getUser',
      'listUsers',
      'clerkRequest',
      'updateUserMetadata',
      'banUser',
      'unbanUser',
      'deleteUser',
      'ClerkApiError',
      'externalAuthClerkSecretDefinitions',
    ]) {
      expect(barrel, name).toHaveProperty(name)
    }
    for (const name of [
      'state',
      'resolveSettings',
      'resolveJwksSource',
      'getSigningKey',
      'isUnder',
      'requireSecureUrl',
      'invalidSettingError',
      'sendJson',
      'tracked',
      'reportFailure',
    ]) {
      expect(barrel, name).not.toHaveProperty(name)
    }
  })
})
