/**
 * Tests for the Clerk bond's signing-key handling (`src/jwks.ts`) and the URL
 * checks it relies on (`src/state.ts`).
 *
 * The global `fetch` is mocked and every key is a real RSA key generated with
 * `node:crypto` — no test ever touches the network.
 *
 * Covers:
 * - Where the keys come from: explicit `CLERK_JWKS_URL`, the Frontend API a
 *   `pk_test_` / `pk_live_` publishable key names, the Backend API `/jwks`
 *   fallback with the secret key, the expected issuer of each, and the
 *   missing-config error
 * - Refusals: malformed publishable keys, insecure http:// and credentialed
 *   URLs, a Backend API JWKS URL without the secret key
 * - `isUnder`: when the secret key may ride along with a JWKS fetch
 * - Caching: one fetch per TTL, shared in-flight fetch, TTL expiry, refetch on
 *   an unknown `kid` (key rotation) at most once per cooldown, failures not
 *   cached and not masked by stale keys
 * - Which JWKS entries are usable: weak (<2048-bit) RSA, encryption keys,
 *   other algorithms and key types, malformed entries
 * - Telemetry: every JWKS failure is reported once via `trackBondFailure`
 */
import { generateKeyPairSync } from 'node:crypto'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  CLERK_JWKS_CACHE_TTL_MS,
  CLERK_JWKS_REFRESH_COOLDOWN_MS,
  ClerkApiError,
  configureClerk,
  resetClerk,
  verifySessionToken,
} from '../index.js'
import { getSigningKey, type JwksSource, resolveJwksSource } from '../jwks.js'
import { isUnder, requireSecureUrl, resolveSettings } from '../state.js'
import {
  BACKEND_JWKS_URL,
  clearClerkEnv,
  encodeSegment,
  FAPI_HOST,
  FAPI_JWKS_URL,
  type FetchMock,
  ISSUER,
  jsonResponse,
  jwksResponse,
  makeKey,
  PUBLISHABLE_KEY,
  publishableKeyFor,
  requestAt,
  restoreClerkEnv,
  SECRET_KEY,
  sessionClaims,
  signToken,
  type TestKey,
  withKid,
} from './fixtures.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch: FetchMock = vi.fn()
const trackBondFailureMock = vi.mocked(trackBondFailure)

const signingKey = makeKey('key-current')
const rotatedKey = makeKey('key-rotated')
const weakKey = makeKey('key-weak', 1024)

/** The Frontend API source a publishable key resolves to. */
const FAPI_SOURCE: JwksSource = { url: FAPI_JWKS_URL, issuer: ISSUER }

/** A fixed point in time for the cache tests, in milliseconds since the Unix epoch. */
const T0 = 1_750_000_000_000

/**
 * Makes the mocked `fetch` answer every request with a JWKS holding these keys.
 * @param keys - The keys to publish.
 */
const serveJwks = (...keys: TestKey[]): void => {
  mockFetch.mockImplementation(async () => jwksResponse(...keys))
}

/**
 * Resolves the JWKS source from the current settings, as a verification does.
 * @returns The source.
 */
const currentSource = (): JwksSource => resolveJwksSource(resolveSettings())

/**
 * Runs a function expected to throw and returns what it threw.
 * @param run - The function.
 * @returns The thrown value.
 */
const thrownBy = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  resetClerk()
  clearClerkEnv()
  serveJwks(signingKey)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

afterAll(() => {
  resetClerk()
  restoreClerkEnv()
})

describe('resolveJwksSource — where the signing keys come from', () => {
  it('reads the Frontend API host out of a pk_test_ publishable key', () => {
    process.env.CLERK_PUBLISHABLE_KEY = PUBLISHABLE_KEY

    expect(currentSource()).toStrictEqual({
      url: FAPI_JWKS_URL,
      issuer: ISSUER,
    })
  })

  it('reads a pk_live_ publishable key, base64 padding included', () => {
    // 'clerk.myapp.dev$' is 16 bytes, so its base64 ends in '=='.
    const key = publishableKeyFor('clerk.myapp.dev', 'live')
    expect(key.endsWith('==')).toBe(true)
    configureClerk({ publishableKey: key })

    expect(currentSource()).toStrictEqual({
      url: 'https://clerk.myapp.dev/.well-known/jwks.json',
      issuer: 'https://clerk.myapp.dev',
    })
  })

  it('takes the publishable key from CLERK_ > VITE_ > NEXT_PUBLIC_, and configureClerk over all', () => {
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = publishableKeyFor('next.example.com')
    expect(currentSource().issuer).toBe('https://next.example.com')

    process.env.VITE_CLERK_PUBLISHABLE_KEY = publishableKeyFor('vite.example.com')
    expect(currentSource().issuer).toBe('https://vite.example.com')

    process.env.CLERK_PUBLISHABLE_KEY = publishableKeyFor('server.example.com')
    expect(currentSource().issuer).toBe('https://server.example.com')

    configureClerk({ publishableKey: publishableKeyFor('explicit.example.com') })
    expect(currentSource().issuer).toBe('https://explicit.example.com')
  })

  it('treats a blank environment variable as unset', () => {
    process.env.CLERK_PUBLISHABLE_KEY = '   '
    process.env.VITE_CLERK_PUBLISHABLE_KEY = PUBLISHABLE_KEY

    expect(currentSource().url).toBe(FAPI_JWKS_URL)
  })

  it('uses an explicit CLERK_JWKS_URL and derives the issuer from a well-known path', () => {
    process.env.CLERK_JWKS_URL = 'https://auth.example.com/.well-known/jwks.json'

    expect(currentSource()).toStrictEqual({
      url: 'https://auth.example.com/.well-known/jwks.json',
      bearer: undefined,
      issuer: 'https://auth.example.com',
    })
  })

  it('derives the issuer from a well-known JWKS URL below a path', () => {
    process.env.CLERK_JWKS_URL = 'https://proxy.example.com/__clerk/.well-known/jwks.json'

    expect(currentSource().issuer).toBe('https://proxy.example.com/__clerk')
  })

  it('leaves the issuer unknown for a JWKS URL that is not a well-known path', () => {
    process.env.CLERK_JWKS_URL = 'https://keys.example.com/clerk-keys'

    expect(currentSource()).toStrictEqual({
      url: 'https://keys.example.com/clerk-keys',
      bearer: undefined,
      issuer: undefined,
    })
  })

  it('fetches from the explicit JWKS URL but expects the issuer the publishable key names (proxy)', () => {
    process.env.CLERK_PUBLISHABLE_KEY = PUBLISHABLE_KEY
    process.env.CLERK_JWKS_URL = 'https://app.example.com/__clerk/.well-known/jwks.json'

    expect(currentSource()).toStrictEqual({
      url: 'https://app.example.com/__clerk/.well-known/jwks.json',
      bearer: undefined,
      issuer: ISSUER,
    })
  })

  it('lets configureClerk({ jwksUrl, issuer }) override env and the derived issuer', () => {
    process.env.CLERK_JWKS_URL = 'https://env.example.com/.well-known/jwks.json'
    configureClerk({
      jwksUrl: 'https://configured.example.com/.well-known/jwks.json',
      issuer: 'https://clerk.custom.dev/',
    })

    expect(currentSource()).toStrictEqual({
      url: 'https://configured.example.com/.well-known/jwks.json',
      bearer: undefined,
      issuer: 'https://clerk.custom.dev',
    })
  })

  it('sends the secret key with a JWKS URL on the Backend API', () => {
    process.env.CLERK_JWKS_URL = BACKEND_JWKS_URL
    process.env.CLERK_SECRET_KEY = SECRET_KEY

    expect(currentSource()).toStrictEqual({
      url: BACKEND_JWKS_URL,
      bearer: SECRET_KEY,
      issuer: undefined,
    })
  })

  it('names CLERK_SECRET_KEY when a Backend API JWKS URL is set without it', () => {
    process.env.CLERK_JWKS_URL = BACKEND_JWKS_URL

    const error = thrownBy(currentSource)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(/^CLERK_SECRET_KEY is not set/)
  })

  it('never sends the secret key to a JWKS URL outside the Backend API base path', () => {
    process.env.CLERK_SECRET_KEY = SECRET_KEY

    process.env.CLERK_JWKS_URL = 'https://api.clerk.com/v10/jwks'
    expect(currentSource().bearer).toBeUndefined()

    process.env.CLERK_JWKS_URL = 'https://evil.example.com/v1/jwks'
    expect(currentSource().bearer).toBeUndefined()
  })

  it('sends the secret key to a JWKS URL under an overridden CLERK_BASE_URL', () => {
    process.env.CLERK_SECRET_KEY = SECRET_KEY
    process.env.CLERK_BASE_URL = 'https://clerk-broker.internal.example.com/v1/'
    process.env.CLERK_JWKS_URL = 'https://clerk-broker.internal.example.com/v1/jwks'

    expect(currentSource().bearer).toBe(SECRET_KEY)
  })

  it('falls back to the Backend API /jwks with the secret key when no publishable key is set', () => {
    process.env.CLERK_SECRET_KEY = SECRET_KEY

    expect(currentSource()).toStrictEqual({
      url: BACKEND_JWKS_URL,
      bearer: SECRET_KEY,
      issuer: undefined,
    })
  })

  it('prefers the public Frontend API over the Backend API when both keys are set', () => {
    process.env.CLERK_SECRET_KEY = SECRET_KEY
    process.env.CLERK_PUBLISHABLE_KEY = PUBLISHABLE_KEY

    expect(currentSource()).toStrictEqual({ url: FAPI_JWKS_URL, issuer: ISSUER })
  })

  it('builds the Backend API fallback from CLERK_BASE_URL, trailing slashes trimmed', () => {
    process.env.CLERK_SECRET_KEY = SECRET_KEY
    process.env.CLERK_BASE_URL = 'https://clerk-proxy.example.com/v1//'

    expect(currentSource().url).toBe('https://clerk-proxy.example.com/v1/jwks')
  })

  it('refuses an insecure CLERK_BASE_URL before the secret key goes to it', () => {
    process.env.CLERK_SECRET_KEY = SECRET_KEY
    process.env.CLERK_BASE_URL = 'http://clerk-proxy.example.com/v1'

    const error = thrownBy(currentSource)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(/^CLERK_BASE_URL must be an https:\/\/ URL/)
  })

  it('throws a config.notConfigured error naming CLERK_PUBLISHABLE_KEY when nothing is set', () => {
    const error = thrownBy(currentSource)

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(
      /^CLERK_PUBLISHABLE_KEY is not set — Clerk session verification is disabled\./,
    )
  })

  it.each([
    ['a secret key in the publishable slot', SECRET_KEY],
    ['an unknown prefix', `pk_prod_${Buffer.from(`${FAPI_HOST}$`).toString('base64')}`],
    ['a payload without the trailing $', `pk_test_${Buffer.from(FAPI_HOST).toString('base64')}`],
    ['a host with a path', `pk_test_${Buffer.from('evil.example.com/x$').toString('base64')}`],
    ['a single-label host', `pk_test_${Buffer.from('localhost$').toString('base64')}`],
    ['non-base64 characters', 'pk_test_not*base64'],
    ['an empty payload', 'pk_test_'],
  ])('refuses %s as CLERK_PUBLISHABLE_KEY', (_label, value) => {
    process.env.CLERK_PUBLISHABLE_KEY = value

    const error = thrownBy(currentSource)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(
      /^CLERK_PUBLISHABLE_KEY is not a Clerk publishable key .* — Clerk session verification is disabled\.$/,
    )
  })

  it.each([
    [
      'plain http to a public host',
      'http://clerk.example.com/.well-known/jwks.json',
      /must be an https:\/\/ URL/,
    ],
    [
      'a credentialed URL',
      'https://' + 'user:pass' + '@clerk.example.com/.well-known/jwks.json',
      /must not contain a username or password/,
    ],
    [
      'a username-only URL',
      'https://user@clerk.example.com/.well-known/jwks.json',
      /must not contain a username or password/,
    ],
    ['a value that is not a URL', 'clerk.example.com/.well-known/jwks.json', /is not a URL/],
    ['another scheme', 'ftp://clerk.example.com/jwks.json', /must be an https:\/\/ URL/],
  ])('refuses %s as CLERK_JWKS_URL', (_label, value, message) => {
    process.env.CLERK_JWKS_URL = value

    const error = thrownBy(currentSource)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(/^CLERK_JWKS_URL /)
    expect((error as Error).message).toMatch(message)
  })

  it('accepts plain http to localhost for a local test double', () => {
    process.env.CLERK_JWKS_URL = 'http://localhost:8787/.well-known/jwks.json'

    expect(currentSource()).toMatchObject({
      url: 'http://localhost:8787/.well-known/jwks.json',
      issuer: 'http://localhost:8787',
    })
  })
})

describe('requireSecureUrl', () => {
  it.each([
    'https://clerk.example.com/.well-known/jwks.json',
    'http://localhost:3000/jwks',
    'http://LOCALHOST/jwks',
    'http://[::1]:3000/jwks',
    'http://127.0.0.1/jwks',
    'http://10.1.2.3/jwks',
    'http://172.16.0.1/jwks',
    'http://172.31.255.255/jwks',
    'http://192.168.1.10/jwks',
    'http://host.docker.internal:4000/jwks',
    'http://gateway.docker.internal/jwks',
  ])('accepts %s', (value) => {
    expect(requireSecureUrl('CLERK_JWKS_URL', value, 'cap').href).toBe(new URL(value).href)
  })

  it.each([
    'http://clerk.example.com/jwks',
    'http://8.8.8.8/jwks',
    'http://172.15.0.1/jwks',
    'http://172.32.0.1/jwks',
    'http://192.169.0.1/jwks',
    'http://11.0.0.1/jwks',
    'http://localhost.evil.example.com/jwks',
    'ws://localhost/jwks',
    'javascript:alert(1)',
    'https://' + 'admin:hunter2' + '@clerk.example.com/jwks',
    '',
    'not a url',
  ])('refuses %j', (value) => {
    const error = thrownBy(() => requireSecureUrl('CLERK_JWKS_URL', value, 'cap'))

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(/^CLERK_JWKS_URL .* — cap is disabled\.$/)
  })
})

describe('isUnder — whether a URL is on the Backend API', () => {
  it.each([
    ['https://api.clerk.com/v1/jwks', 'https://api.clerk.com/v1', true],
    ['https://api.clerk.com/v1', 'https://api.clerk.com/v1', true],
    ['https://api.clerk.com/v1/jwks', 'https://api.clerk.com/v1/', true],
    ['https://API.CLERK.COM:443/v1/jwks', 'https://api.clerk.com/v1', true],
    ['https://api.clerk.com/anything', 'https://api.clerk.com', true],
    ['https://api.clerk.com/v10/jwks', 'https://api.clerk.com/v1', false],
    ['https://api.clerk.com/v2/jwks', 'https://api.clerk.com/v1', false],
    ['https://api.clerk.com.evil.example/v1/jwks', 'https://api.clerk.com/v1', false],
    ['https://api.clerk.com:8443/v1/jwks', 'https://api.clerk.com/v1', false],
    ['http://api.clerk.com/v1/jwks', 'https://api.clerk.com/v1', false],
    ['https://api.clerk.com/v1/jwks', 'not a url', false],
  ])('%s under %s → %s', (url, base, expected) => {
    expect(isUnder(new URL(url), base)).toBe(expected)
  })
})

describe('getSigningKey — caching and key rotation', () => {
  it('fetches the JWKS once with a GET that refuses redirects, sends no secret, and caches it', async () => {
    const first = await getSigningKey(FAPI_SOURCE, 'key-current', T0)
    const second = await getSigningKey(FAPI_SOURCE, 'key-current', T0 + 1000)

    expect(first?.equals(signingKey.publicKey)).toBe(true)
    expect(second).toBe(first)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const request = requestAt(mockFetch, 0)
    expect(request.url).toBe(FAPI_JWKS_URL)
    expect(request.init.method).toBe('GET')
    expect(request.init.redirect).toBe('error')
    expect(request.init.signal).toBeInstanceOf(AbortSignal)
    expect(request.init.body).toBeUndefined()
    expect(request.headers.get('accept')).toBe('application/json')
    expect(request.headers.has('authorization')).toBe(false)
  })

  it('authenticates a Backend API JWKS fetch with the secret key', async () => {
    await getSigningKey(
      { url: BACKEND_JWKS_URL, bearer: SECRET_KEY, issuer: undefined },
      'key-current',
      T0,
    )

    expect(requestAt(mockFetch, 0).headers.get('authorization')).toBe(`Bearer ${SECRET_KEY}`)
  })

  it('shares one in-flight fetch between parallel lookups', async () => {
    const keys = await Promise.all([
      getSigningKey(FAPI_SOURCE, 'key-current', T0),
      getSigningKey(FAPI_SOURCE, 'key-current', T0),
      getSigningKey(FAPI_SOURCE, 'unknown', T0),
    ])

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(keys[0]?.equals(signingKey.publicKey)).toBe(true)
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).toBeUndefined()
  })

  it('refetches once the cache TTL has passed', async () => {
    await getSigningKey(FAPI_SOURCE, 'key-current', T0)
    await getSigningKey(FAPI_SOURCE, 'key-current', T0 + CLERK_JWKS_CACHE_TTL_MS - 1)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    await getSigningKey(FAPI_SOURCE, 'key-current', T0 + CLERK_JWKS_CACHE_TTL_MS)
    expect(mockFetch).toHaveBeenCalledTimes(2)

    // The TTL restarts from the refetch.
    await getSigningKey(FAPI_SOURCE, 'key-current', T0 + 2 * CLERK_JWKS_CACHE_TTL_MS - 1)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('stops trusting a key Clerk removed once the TTL has passed', async () => {
    serveJwks(signingKey, rotatedKey)
    expect(await getSigningKey(FAPI_SOURCE, 'key-current', T0)).toBeDefined()

    serveJwks(rotatedKey)
    expect(
      await getSigningKey(FAPI_SOURCE, 'key-current', T0 + CLERK_JWKS_CACHE_TTL_MS),
    ).toBeUndefined()
  })

  it('refetches on an unknown kid (key rotation), at most once per cooldown', async () => {
    await getSigningKey(FAPI_SOURCE, 'key-current', T0)
    serveJwks(signingKey, rotatedKey)

    // Within the cooldown of the first fetch: no refetch, the kid is unknown.
    expect(await getSigningKey(FAPI_SOURCE, 'key-rotated', T0 + 1000)).toBeUndefined()
    expect(
      await getSigningKey(FAPI_SOURCE, 'made-up', T0 + CLERK_JWKS_REFRESH_COOLDOWN_MS - 1),
    ).toBeUndefined()
    expect(mockFetch).toHaveBeenCalledTimes(1)

    // Past the cooldown: one refetch picks up the rotated key.
    const rotated = await getSigningKey(
      FAPI_SOURCE,
      'key-rotated',
      T0 + CLERK_JWKS_REFRESH_COOLDOWN_MS,
    )
    expect(rotated?.equals(rotatedKey.publicKey)).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(2)

    // Made-up kids right after cannot force another fetch.
    expect(
      await getSigningKey(FAPI_SOURCE, 'made-up', T0 + CLERK_JWKS_REFRESH_COOLDOWN_MS + 1000),
    ).toBeUndefined()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    // A known kid never waits on the cooldown and never refetches.
    expect(
      await getSigningKey(FAPI_SOURCE, 'key-current', T0 + CLERK_JWKS_REFRESH_COOLDOWN_MS + 2000),
    ).toBeDefined()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('verifies a token signed with a rotated key once the cooldown allows a refetch', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T0)
    process.env.CLERK_PUBLISHABLE_KEY = PUBLISHABLE_KEY

    expect(await verifySessionToken(signToken(signingKey, sessionClaims()))).not.toBeNull()
    serveJwks(signingKey, rotatedKey)

    vi.setSystemTime(T0 + 5000)
    expect(await verifySessionToken(signToken(rotatedKey, sessionClaims()))).toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(1)

    vi.setSystemTime(T0 + CLERK_JWKS_REFRESH_COOLDOWN_MS)
    expect(await verifySessionToken(signToken(rotatedKey, sessionClaims()))).toMatchObject({
      userId: sessionClaims().sub,
    })
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('keeps a cache per JWKS URL and drops it on configureClerk', async () => {
    const other: JwksSource = {
      url: 'https://other.example.com/.well-known/jwks.json',
      issuer: undefined,
    }
    await getSigningKey(FAPI_SOURCE, 'key-current', T0)
    await getSigningKey(other, 'key-current', T0)
    expect(mockFetch).toHaveBeenCalledTimes(2)

    await getSigningKey(FAPI_SOURCE, 'key-current', T0 + 1)
    expect(mockFetch).toHaveBeenCalledTimes(2)

    configureClerk({ clockSkewSeconds: 5 })
    await getSigningKey(FAPI_SOURCE, 'key-current', T0 + 2)
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it('reports a failed fetch as ClerkApiError + trackBondFailure, and does not cache it', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(503, { errors: [{ code: 'service_unavailable', message: 'Down' }] }),
    )

    const error = await getSigningKey(FAPI_SOURCE, 'key-current', T0).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(ClerkApiError)
    expect(error).toMatchObject({ status: 503, code: 'service_unavailable' })
    expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'getJwks',
      error: { name: 'ClerkHttp503' },
    })

    // The next lookup asks again rather than replaying the failure.
    expect(await getSigningKey(FAPI_SOURCE, 'key-current', T0 + 1)).toBeDefined()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('fails rather than trusting stale keys when the refetch after the TTL fails', async () => {
    await getSigningKey(FAPI_SOURCE, 'key-current', T0)
    mockFetch.mockResolvedValueOnce(new Response('Bad gateway', { status: 502 }))

    await expect(
      getSigningKey(FAPI_SOURCE, 'key-current', T0 + CLERK_JWKS_CACHE_TTL_MS),
    ).rejects.toMatchObject({
      name: 'ClerkApiError',
      status: 502,
      message: 'Clerk API error 502: Bad gateway',
    })
  })

  it('reports a network failure with the fetch error itself', async () => {
    const networkError = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(networkError)

    await expect(getSigningKey(FAPI_SOURCE, 'key-current', T0)).rejects.toBe(networkError)
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'getJwks',
      error: { name: 'ClerkError' },
    })
  })
})

describe('getSigningKey — which JWKS entries are usable', () => {
  it('rejects a set whose only key is weak RSA (<2048-bit)', async () => {
    serveJwks(weakKey)

    await expect(getSigningKey(FAPI_SOURCE, 'key-weak', T0)).rejects.toMatchObject({
      name: 'ClerkApiError',
      status: 200,
      message: 'Clerk API error 200: the JWKS response holds no usable RS256 signing key',
    })
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'getJwks',
      error: { name: 'ClerkHttp200' },
    })
  })

  it('skips a weak key, an encryption key and other algorithms or key types, keeping the rest', async () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
      format: 'jwk',
    })
    const { kid: _kid, ...noKid } = signingKey.jwk
    const { use: _use, alg: _alg, ...bare } = withKid(signingKey, 'key-bare').jwk
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        keys: [
          weakKey.jwk,
          { ...signingKey.jwk, kid: 'key-enc', use: 'enc' },
          { ...signingKey.jwk, kid: 'key-rs512', alg: 'RS512' },
          { ...ec, kid: 'key-ec', use: 'sig', alg: 'ES256' },
          { ...signingKey.jwk, kid: 'key-oct', kty: 'oct' },
          { ...signingKey.jwk, kid: 'key-tiny', n: 'AQAB' },
          { ...signingKey.jwk, kid: 'key-no-e', e: '' },
          noKid,
          'not-a-key',
          null,
          bare,
          rotatedKey.jwk,
        ],
      }),
    )

    for (const kid of [
      'key-weak',
      'key-enc',
      'key-rs512',
      'key-ec',
      'key-oct',
      'key-tiny',
      'key-no-e',
    ]) {
      expect(await getSigningKey(FAPI_SOURCE, kid, T0), kid).toBeUndefined()
    }
    expect((await getSigningKey(FAPI_SOURCE, 'key-bare', T0))?.equals(signingKey.publicKey)).toBe(
      true,
    )
    expect(
      (await getSigningKey(FAPI_SOURCE, 'key-rotated', T0))?.equals(rotatedKey.publicKey),
    ).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('rejects a token signed by a weak key even when the set also holds a strong one', async () => {
    serveJwks(weakKey, signingKey)
    process.env.CLERK_PUBLISHABLE_KEY = PUBLISHABLE_KEY

    expect(await verifySessionToken(signToken(weakKey, sessionClaims()))).toBeNull()
    expect(await verifySessionToken(signToken(signingKey, sessionClaims()))).not.toBeNull()
  })

  it.each([
    ['a JSON object without keys', jsonResponse(200, { foo: 1 })],
    ['keys that are not an array', jsonResponse(200, { keys: 'nope' })],
    ['an empty set', jsonResponse(200, { keys: [] })],
    ['a JSON array', jsonResponse(200, [signingKey.jwk])],
    ['an HTML page', new Response('<html>login</html>', { status: 200 })],
    ['an empty body', new Response('', { status: 200 })],
  ])('rejects %s as ClerkApiError', async (_label, response) => {
    mockFetch.mockResolvedValueOnce(response)

    await expect(getSigningKey(FAPI_SOURCE, 'key-current', T0)).rejects.toBeInstanceOf(
      ClerkApiError,
    )
    expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
  })

  it('does not mistake a forged header kid for a key: the JSON is never trusted before the signature', async () => {
    process.env.CLERK_PUBLISHABLE_KEY = PUBLISHABLE_KEY
    const header = encodeSegment({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'key-current',
      jwk: rotatedKey.jwk,
    })
    const genuine = signToken(rotatedKey, sessionClaims()).split('.')

    expect(await verifySessionToken(`${header}.${genuine[1]}.${genuine[2]}`)).toBeNull()
  })
})
