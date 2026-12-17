/**
 * Tests for `@molecule/api-external-auth-auth0`: token verification.
 *
 * The global `fetch` is mocked and every token is signed with RSA keys
 * generated in `fixtures.ts` — no test ever touches the network.
 *
 * Covers:
 * - `provider` conformance to the `@molecule/api-external-auth` contract:
 *   user tokens → `{ userId, email }`, verified-email rule, machine tokens and
 *   every kind of bad token → null, missing-config error
 * - `verifyAuth0Token` claims narrowing, and each rejection (format, algorithm,
 *   signature, issuer, audience, expiry, not-before)
 * - Signing keys: exact JWKS request, caching, shared in-flight fetch, expiry,
 *   key-rotation refetch with its cooldown, unusable keys
 * - Vendor failures: 4xx/5xx → `Auth0ApiError` + `trackBondFailure`, network
 *   failure → `trackBondFailure`, nothing cached
 * - Configuration: lazy env, domain normalization, `AUTH0_BASE_URL`,
 *   `configureAuth0` (wins over env, merges, invalidates), `resetAuth0`
 * - Secret definitions and their registration
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import type { ExternalAuthProvider } from '@molecule/api-external-auth'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  AUTH0_DEFAULT_BASE_URL,
  AUTH0_JWKS_CACHE_TTL_MS,
  AUTH0_JWKS_REFETCH_COOLDOWN_MS,
  AUTH0_REQUEST_TIMEOUT_MS,
  Auth0ApiError,
  configureAuth0,
  externalAuthAuth0SecretDefinitions,
  provider,
  resetAuth0,
  verifyAuth0Token,
} from '../index.js'
import {
  AUDIENCE,
  DOMAIN,
  encodeSegment,
  ENV_KEYS,
  type FetchMock,
  forgeHs256Token,
  ISSUER,
  jsonResponse,
  JWKS_URL,
  jwksResponse,
  makeKey,
  nowSeconds,
  requestAt,
  requestedUrls,
  signToken,
  type TestKey,
  userClaims,
} from './fixtures.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch: FetchMock = vi.fn()
const trackBondFailureMock = vi.mocked(trackBondFailure)

const signingKey = makeKey('key-current')
const rotatedKey = makeKey('key-rotated')
/** A different key pair that claims the tenant key's id. */
const impostorKey = makeKey('key-current')
const weakKey = makeKey('key-weak', 1024)

/** The same key pair under another key id (a made-up `kid` costs no key generation). */
const withKid = (key: TestKey, kid: string): TestKey => ({
  ...key,
  kid,
  jwk: { ...key.jwk, kid },
})

/** Makes the mocked `fetch` answer every request with a JWKS holding these keys. */
const serveJwks = (...keys: TestKey[]): void => {
  mockFetch.mockImplementation(async () => jwksResponse(...keys))
}

const originalEnv: Record<string, string | undefined> = {}
for (const key of ENV_KEYS) originalEnv[key] = process.env[key]

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  resetAuth0()
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.AUTH0_DOMAIN = DOMAIN
  serveJwks(signingKey)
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

describe('provider (ExternalAuthProvider conformance)', () => {
  it('satisfies the @molecule/api-external-auth contract', () => {
    // Type-level conformance (compile error here = broken contract) + shape.
    const conforming: ExternalAuthProvider = provider
    expect(Object.keys(conforming)).toEqual(['verifyUserToken'])
    expect(typeof conforming.verifyUserToken).toBe('function')
  })

  it('verifies a user access token against the tenant JWKS', async () => {
    const user = await provider.verifyUserToken(signToken(signingKey, userClaims()))

    expect(user).toStrictEqual({ userId: 'auth0|user-123', email: undefined })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const { url, init, headers } = requestAt(mockFetch, 0)
    expect(url).toBe('https://tenant.us.auth0.com/.well-known/jwks.json')
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.body).toBeUndefined()
    expect(headers.get('accept')).toBe('application/json')
    expect(headers.has('authorization')).toBe(false)
    expect(trackBondFailureMock).not.toHaveBeenCalled()
  })

  it('returns the email of an ID token whose email Auth0 has verified', async () => {
    const idToken = signToken(
      signingKey,
      userClaims({
        sub: 'google-oauth2|987',
        aud: 'spa-client-id',
        email: 'ada@example.com',
        email_verified: true,
      }),
    )

    await expect(provider.verifyUserToken(idToken)).resolves.toStrictEqual({
      userId: 'google-oauth2|987',
      email: 'ada@example.com',
    })
  })

  it.each([
    ['is explicitly unverified', { email: 'ada@example.com', email_verified: false }],
    ['carries no email_verified claim', { email: 'ada@example.com' }],
    [
      'has a non-boolean email_verified claim',
      { email: 'ada@example.com', email_verified: 'true' },
    ],
    ['is not a string', { email: 42, email_verified: true }],
  ])('omits an email that %s', async (_case, claims) => {
    const user = await provider.verifyUserToken(signToken(signingKey, userClaims(claims)))

    expect(user).toStrictEqual({ userId: 'auth0|user-123', email: undefined })
  })

  it('accepts the raw Authorization header value', async () => {
    const token = signToken(signingKey, userClaims())

    await expect(provider.verifyUserToken(`Bearer ${token}`)).resolves.toMatchObject({
      userId: 'auth0|user-123',
    })
    await expect(provider.verifyUserToken(`bearer   ${token}  `)).resolves.toMatchObject({
      userId: 'auth0|user-123',
    })
  })

  it('returns null for an empty token without reading config or fetching keys', async () => {
    delete process.env.AUTH0_DOMAIN

    await expect(provider.verifyUserToken('')).resolves.toBeNull()
    await expect(provider.verifyUserToken('   ')).resolves.toBeNull()
    await expect(provider.verifyUserToken('Bearer ')).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns null for a token that is not a string at runtime', async () => {
    const notAString = undefined as unknown as string

    await expect(provider.verifyUserToken(notAString)).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['the client-credentials grant type', { gty: 'client-credentials' }],
    ['a <azp>@clients subject', { sub: 'm2m-client-id@clients', azp: 'm2m-client-id' }],
    [
      'a <client_id>@clients subject (RFC 9068 profile)',
      { sub: 'm2m-client-id@clients', azp: undefined, client_id: 'm2m-client-id' },
    ],
    ['a non-user subject profile', { sub: 'agt_72jbvv7LfRKYp59gtRLtkn', sub_profile: 'ai_agent' }],
  ])('returns null for a valid machine token with %s', async (_case, claims) => {
    const token = signToken(signingKey, userClaims(claims))

    await expect(provider.verifyUserToken(token)).resolves.toBeNull()
    // The same token IS validly signed: only the user-facing contract refuses it.
    await expect(verifyAuth0Token(token)).resolves.not.toBeNull()
  })

  it('accepts a user token that says so with sub_profile', async () => {
    const token = signToken(signingKey, userClaims({ sub_profile: 'user', gty: 'password' }))

    await expect(provider.verifyUserToken(token)).resolves.toMatchObject({
      userId: 'auth0|user-123',
    })
  })

  it('returns null (never throws) for a bad token', async () => {
    const expired = signToken(signingKey, userClaims({ exp: nowSeconds() - 60 }))

    await expect(provider.verifyUserToken(expired)).resolves.toBeNull()
    await expect(provider.verifyUserToken('opaque-access-token')).resolves.toBeNull()
  })

  it('throws the tagged config error when AUTH0_DOMAIN is missing', async () => {
    delete process.env.AUTH0_DOMAIN

    const error = await provider.verifyUserToken(signToken(signingKey, userClaims())).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    const { message } = error as Error
    expect(message).toContain('AUTH0_DOMAIN is not set — Auth0 token verification is disabled.')
    expect(message).toContain(
      'https://auth0.com/docs/get-started/applications/application-settings',
    )
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailureMock).not.toHaveBeenCalled()
  })
})

describe('verifyAuth0Token', () => {
  it('returns the verified claims, narrowed, plus the full payload', async () => {
    const iat = nowSeconds()
    const payload = userClaims({
      aud: [AUDIENCE, `${ISSUER}userinfo`],
      iat,
      exp: iat + 600,
      scope: 'openid profile read:posts',
      permissions: ['read:posts', 'publish:posts', 7],
      email: 'ada@example.com',
      email_verified: false,
      'https://example.com/roles': ['editor'],
    })

    const claims = await verifyAuth0Token(signToken(signingKey, payload))

    expect(claims).toStrictEqual({
      iss: 'https://tenant.us.auth0.com/',
      sub: 'auth0|user-123',
      aud: ['https://api.example.com', 'https://tenant.us.auth0.com/userinfo'],
      exp: iat + 600,
      iat,
      azp: 'spa-client-id',
      scope: 'openid profile read:posts',
      permissions: ['read:posts', 'publish:posts'],
      email: 'ada@example.com',
      email_verified: false,
      claims: payload,
    })
  })

  it('turns a single aud string into a list and leaves absent claims undefined', async () => {
    const exp = nowSeconds() + 60
    const payload = { iss: ISSUER, sub: 'auth0|minimal', aud: AUDIENCE, exp }

    await expect(verifyAuth0Token(signToken(signingKey, payload))).resolves.toStrictEqual({
      iss: ISSUER,
      sub: 'auth0|minimal',
      aud: [AUDIENCE],
      exp,
      iat: undefined,
      azp: undefined,
      scope: undefined,
      permissions: undefined,
      email: undefined,
      email_verified: undefined,
      claims: payload,
    })
  })

  it('returns the claims of a machine token', async () => {
    const token = signToken(
      signingKey,
      userClaims({ sub: 'm2m-client-id@clients', azp: 'm2m-client-id', gty: 'client-credentials' }),
    )

    await expect(verifyAuth0Token(token)).resolves.toMatchObject({
      sub: 'm2m-client-id@clients',
      claims: { gty: 'client-credentials' },
    })
  })

  it('accepts a token with the at+jwt type and a not-before in the past', async () => {
    const token = signToken(signingKey, userClaims({ nbf: nowSeconds() - 5 }), { typ: 'at+jwt' })

    await expect(verifyAuth0Token(token)).resolves.toMatchObject({ sub: 'auth0|user-123' })
  })

  describe('resolves null without reporting a failure', () => {
    const valid = (): string => signToken(signingKey, userClaims())
    const withPayload = (payload: unknown): string => signToken(signingKey, payload)
    const withHeader = (header: Record<string, unknown>): string =>
      signToken(signingKey, userClaims(), header)

    it.each<[string, () => string]>([
      ['an opaque (non-JWT) access token', () => 'q8Zx2nWvP0aTtR5yLm3K'],
      ['a token with two segments', () => valid().split('.').slice(0, 2).join('.')],
      ['a token with four segments', () => `${valid()}.extra`],
      ['a token with an empty signature', () => `${valid().split('.').slice(0, 2).join('.')}.`],
      ['a token with characters outside base64url', () => valid().replace('.', '.+/=')],
      ['a header that is not JSON', () => `bm90LWpzb24.${valid().split('.').slice(1).join('.')}`],
      ['a header that is not a JSON object', () => `${encodeSegment([1])}.e30.c2ln`],
      ['an unsigned token (alg none)', () => withHeader({ alg: 'none' })],
      ['an HS256 token keyed with the public key', () => forgeHs256Token(signingKey, userClaims())],
      ['a PS256 token', () => withHeader({ alg: 'PS256' })],
      ['a token without a key id', () => withHeader({ kid: undefined })],
      ['a token with a non-string key id', () => withHeader({ kid: 7 })],
      ['a token with critical header extensions', () => withHeader({ crit: ['exp'] })],
      [
        'a payload swapped after signing',
        () => {
          const [header, , signature] = valid().split('.')
          return `${header}.${encodeSegment(userClaims({ sub: 'auth0|admin' }))}.${signature}`
        },
      ],
      [
        'a signature from another key claiming the same key id',
        () => signToken(impostorKey, userClaims()),
      ],
      ['a signature cut short', () => valid().slice(0, -20)],
      ['a payload that is not a JSON object', () => withPayload(['auth0|user-123'])],
      [
        'another tenant as issuer',
        () => withPayload(userClaims({ iss: 'https://evil.auth0.com/' })),
      ],
      [
        'the issuer without its trailing slash',
        () => withPayload(userClaims({ iss: `https://${DOMAIN}` })),
      ],
      ['no issuer', () => withPayload(userClaims({ iss: undefined }))],
      ['no subject', () => withPayload(userClaims({ sub: undefined }))],
      ['a blank subject', () => withPayload(userClaims({ sub: '  ' }))],
      ['a non-string subject', () => withPayload(userClaims({ sub: 123 }))],
      ['an expiry in the past', () => withPayload(userClaims({ exp: nowSeconds() - 1 }))],
      ['no expiry', () => withPayload(userClaims({ exp: undefined }))],
      ['a non-numeric expiry', () => withPayload(userClaims({ exp: '9999999999' }))],
      ['a not-before in the future', () => withPayload(userClaims({ nbf: nowSeconds() + 60 }))],
      ['a non-numeric not-before', () => withPayload(userClaims({ nbf: 'soon' }))],
    ])('for %s', async (_case, makeToken) => {
      await expect(verifyAuth0Token(makeToken())).resolves.toBeNull()
      expect(trackBondFailureMock).not.toHaveBeenCalled()
    })
  })

  it('rejects a token at the very second it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T12:00:00.000Z'))
    const now = nowSeconds()

    await expect(
      verifyAuth0Token(signToken(signingKey, userClaims({ exp: now + 1 }))),
    ).resolves.not.toBeNull()
    await expect(
      verifyAuth0Token(signToken(signingKey, userClaims({ exp: now }))),
    ).resolves.toBeNull()
    await expect(
      verifyAuth0Token(signToken(signingKey, userClaims({ nbf: now }))),
    ).resolves.not.toBeNull()
  })

  describe('audience', () => {
    it('does not check aud while AUTH0_AUDIENCE is unset', async () => {
      const other = signToken(signingKey, userClaims({ aud: 'https://other-api.example.com' }))
      const none = signToken(signingKey, userClaims({ aud: undefined }))

      await expect(verifyAuth0Token(other)).resolves.toMatchObject({
        aud: ['https://other-api.example.com'],
      })
      await expect(verifyAuth0Token(none)).resolves.toMatchObject({ aud: [] })
    })

    it('accepts a token issued for AUTH0_AUDIENCE, as a string or in a list', async () => {
      process.env.AUTH0_AUDIENCE = AUDIENCE

      await expect(
        verifyAuth0Token(signToken(signingKey, userClaims({ aud: AUDIENCE }))),
      ).resolves.not.toBeNull()
      await expect(
        verifyAuth0Token(
          signToken(signingKey, userClaims({ aud: [`${ISSUER}userinfo`, AUDIENCE] })),
        ),
      ).resolves.not.toBeNull()
    })

    it.each([
      ['another API', 'https://other-api.example.com'],
      ['a list without it', ['https://other-api.example.com', `${ISSUER}userinfo`]],
      ['a prefix of it', 'https://api.example'],
      ['nothing', undefined],
      ['a non-string value', 42],
    ])('rejects a token issued for %s when AUTH0_AUDIENCE is set', async (_case, aud) => {
      process.env.AUTH0_AUDIENCE = AUDIENCE

      await expect(verifyAuth0Token(signToken(signingKey, userClaims({ aud })))).resolves.toBeNull()
    })
  })
})

describe('signing keys (JWKS)', () => {
  const freeze = (): void => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T12:00:00.000Z'))
  }

  it('fetches the keys once and reuses them', async () => {
    await verifyAuth0Token(signToken(signingKey, userClaims()))
    await verifyAuth0Token(signToken(signingKey, userClaims({ sub: 'auth0|other' })))
    await verifyAuth0Token('not-a-jwt')

    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('shares one fetch between verifications that start together', async () => {
    const results = await Promise.all([
      verifyAuth0Token(signToken(signingKey, userClaims({ sub: 'auth0|a' }))),
      verifyAuth0Token(signToken(signingKey, userClaims({ sub: 'auth0|b' }))),
      verifyAuth0Token(signToken(signingKey, userClaims({ sub: 'auth0|c' }))),
    ])

    expect(results.map((claims) => (claims ? claims.sub : null))).toEqual([
      'auth0|a',
      'auth0|b',
      'auth0|c',
    ])
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('fetches again once the cache lifetime has passed', async () => {
    freeze()
    await verifyAuth0Token(signToken(signingKey, userClaims()))

    vi.advanceTimersByTime(AUTH0_JWKS_CACHE_TTL_MS - 1)
    await verifyAuth0Token(signToken(signingKey, userClaims()))
    expect(mockFetch).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(1)
    await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).resolves.not.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('picks up a rotated key by fetching again on an unknown key id', async () => {
    freeze()
    await verifyAuth0Token(signToken(signingKey, userClaims()))
    serveJwks(signingKey, rotatedKey)
    vi.advanceTimersByTime(AUTH0_JWKS_REFETCH_COOLDOWN_MS)

    await expect(verifyAuth0Token(signToken(rotatedKey, userClaims()))).resolves.toMatchObject({
      sub: 'auth0|user-123',
    })
    expect(mockFetch).toHaveBeenCalledTimes(2)
    // The token signed with the older, still published key keeps verifying.
    await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).resolves.not.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('does not fetch for unknown key ids more than once per cooldown', async () => {
    freeze()
    await verifyAuth0Token(signToken(signingKey, userClaims()))
    const unknown = (): string => signToken(rotatedKey, userClaims())

    // Right after a fetch: the unknown key id cannot be a rotation yet.
    vi.advanceTimersByTime(AUTH0_JWKS_REFETCH_COOLDOWN_MS - 1)
    await expect(verifyAuth0Token(unknown())).resolves.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(1)

    // After the cooldown: one refetch, which still has no such key.
    vi.advanceTimersByTime(1)
    await expect(verifyAuth0Token(unknown())).resolves.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    // A burst of made-up key ids right after it causes no further requests.
    await Promise.all([
      verifyAuth0Token(unknown()),
      verifyAuth0Token(signToken(withKid(rotatedKey, 'kid-a'), userClaims())),
      verifyAuth0Token(signToken(withKid(rotatedKey, 'kid-b'), userClaims())),
    ])
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('ignores published keys it cannot use for RS256', async () => {
    const { n, e } = signingKey.jwk
    mockFetch.mockImplementation(async () =>
      jsonResponse(200, {
        keys: [
          { ...rotatedKey.jwk, use: 'enc' },
          { ...rotatedKey.jwk, kid: 'key-rs384', alg: 'RS384' },
          { kty: 'EC', kid: 'key-ec', crv: 'P-256', x: 'AA', y: 'AA' },
          { kty: 'RSA', kid: 'key-no-modulus', e },
          { kty: 'RSA', kid: 'key-bad-modulus', n: 42, e },
          { kty: 'RSA', kid: '', n, e },
          { kty: 'RSA', n, e },
          weakKey.jwk,
          'not-a-key',
          null,
          { kty: 'RSA', kid: 'key-current', n, e },
        ],
      }),
    )

    // The one usable entry (no `use`, no `alg`) still verifies…
    await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).resolves.not.toBeNull()
    // …while tokens signed with the skipped keys do not.
    await expect(verifyAuth0Token(signToken(rotatedKey, userClaims()))).resolves.toBeNull()
    await expect(
      verifyAuth0Token(signToken(rotatedKey, userClaims(), { kid: 'key-rs384' })),
    ).resolves.toBeNull()
    await expect(verifyAuth0Token(signToken(weakKey, userClaims()))).resolves.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it.each<[string, unknown]>([
    ['no keys', { keys: [] }],
    ['only unusable keys', { keys: [{ ...rotatedKey.jwk, use: 'enc' }, weakKey.jwk] }],
    ['no keys array', { message: 'hello' }],
    ['a non-object body', ['keys']],
  ])('throws Auth0ApiError and reports it for a 200 with %s', async (_case, body) => {
    mockFetch.mockImplementation(async () => jsonResponse(200, body))

    const error = await verifyAuth0Token(signToken(signingKey, userClaims())).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    expect(error).toBeInstanceOf(Auth0ApiError)
    expect(error).toMatchObject({ status: 200, code: 'invalid_response' })
    expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-auth0',
      operation: 'getJwks',
      error: { name: 'Auth0Http200' },
      detail: 'invalid_response',
    })
  })

  it('throws Auth0ApiError and reports it when the JWKS endpoint answers 5xx', async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(503, { error: 'temporarily_unavailable', error_description: 'Try again.' }),
    )

    const error = await provider.verifyUserToken(signToken(signingKey, userClaims())).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    expect(error).toBeInstanceOf(Auth0ApiError)
    expect(error).toMatchObject({
      name: 'Auth0ApiError',
      status: 503,
      code: 'temporarily_unavailable',
      message: 'Auth0 API error 503 (temporarily_unavailable): Try again.',
      body: { error: 'temporarily_unavailable', error_description: 'Try again.' },
    })
    // Not tagged: the API middleware must answer its generic 500, not Auth0's status.
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-auth0',
      operation: 'getJwks',
      error: { name: 'Auth0Http503' },
      detail: 'temporarily_unavailable',
    })
  })

  it('throws Auth0ApiError for a 4xx with a non-JSON body (a wrong domain)', async () => {
    mockFetch.mockImplementation(
      async () => new Response('<html>Not Found</html>', { status: 404 }),
    )

    const error = await verifyAuth0Token(signToken(signingKey, userClaims())).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    expect(error).toBeInstanceOf(Auth0ApiError)
    expect(error).toMatchObject({
      status: 404,
      code: undefined,
      body: undefined,
      message: 'Auth0 API error 404: <html>Not Found</html>',
    })
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-auth0',
      operation: 'getJwks',
      error: { name: 'Auth0Http404' },
    })
  })

  it('says so when an error response has no body at all', async () => {
    mockFetch.mockImplementation(async () => new Response('', { status: 502 }))

    await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).rejects.toThrow(
      'Auth0 API error 502: no response body',
    )
  })

  it('reports and rethrows a network failure', async () => {
    const failure = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(failure)

    await expect(provider.verifyUserToken(signToken(signingKey, userClaims()))).rejects.toBe(
      failure,
    )
    expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-auth0',
      operation: 'getJwks',
      error: { name: 'Auth0Error' },
    })
  })

  it('reports one failure for verifications that shared the failed fetch', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))

    const results = await Promise.allSettled([
      verifyAuth0Token(signToken(signingKey, userClaims())),
      verifyAuth0Token(signToken(signingKey, userClaims())),
    ])

    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
  })

  it('does not cache a failed fetch: the next verification tries again', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    const token = signToken(signingKey, userClaims())

    await expect(verifyAuth0Token(token)).rejects.toThrow('fetch failed')
    await expect(verifyAuth0Token(token)).resolves.toMatchObject({ sub: 'auth0|user-123' })
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('exposes the request timeout and cache constants', () => {
    expect(AUTH0_REQUEST_TIMEOUT_MS).toBe(15_000)
    expect(AUTH0_JWKS_CACHE_TTL_MS).toBe(600_000)
    expect(AUTH0_JWKS_REFETCH_COOLDOWN_MS).toBe(30_000)
  })
})

describe('configuration', () => {
  it('reads the environment on each call, not at import', async () => {
    const otherTenantKey = rotatedKey
    process.env.AUTH0_DOMAIN = 'first.eu.auth0.com'
    await verifyAuth0Token(signToken(signingKey, userClaims()))

    process.env.AUTH0_DOMAIN = 'second.eu.auth0.com'
    serveJwks(otherTenantKey)
    const token = signToken(otherTenantKey, userClaims({ iss: 'https://second.eu.auth0.com/' }))

    await expect(verifyAuth0Token(token)).resolves.toMatchObject({
      iss: 'https://second.eu.auth0.com/',
    })
    // Keys cached for one tenant are never used for another.
    expect(requestedUrls(mockFetch)).toEqual([
      'https://first.eu.auth0.com/.well-known/jwks.json',
      'https://second.eu.auth0.com/.well-known/jwks.json',
    ])
  })

  it.each([
    'https://Tenant.US.auth0.com/',
    '  tenant.us.auth0.com  ',
    'TENANT.us.auth0.com/',
    'https://tenant.us.auth0.com/some/path?x=1',
  ])('normalizes AUTH0_DOMAIN=%j to the bare host', async (domain) => {
    process.env.AUTH0_DOMAIN = domain

    await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).resolves.toMatchObject({
      iss: ISSUER,
    })
    expect(requestedUrls(mockFetch)).toEqual([JWKS_URL])
  })

  it.each(['', '   ', 'https://'])('treats AUTH0_DOMAIN=%j as not configured', async (domain) => {
    process.env.AUTH0_DOMAIN = domain

    await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
  })

  it('names the default base URL as a template of the domain', () => {
    expect(AUTH0_DEFAULT_BASE_URL).toBe('https://{domain}')
  })

  it('sends requests to AUTH0_BASE_URL while the issuer stays the domain', async () => {
    process.env.AUTH0_BASE_URL = 'https://auth0-proxy.example.com/tenant//'

    await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).resolves.toMatchObject({
      iss: ISSUER,
    })
    expect(requestedUrls(mockFetch)).toEqual([
      'https://auth0-proxy.example.com/tenant/.well-known/jwks.json',
    ])
    // A token naming the proxy as its issuer is not the tenant's.
    await expect(
      verifyAuth0Token(
        signToken(signingKey, userClaims({ iss: 'https://auth0-proxy.example.com/tenant/' })),
      ),
    ).resolves.toBeNull()
  })

  it('still requires AUTH0_DOMAIN when only AUTH0_BASE_URL is set', async () => {
    delete process.env.AUTH0_DOMAIN
    process.env.AUTH0_BASE_URL = 'https://auth0-proxy.example.com'

    await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  describe('configureAuth0', () => {
    it('wins over the environment', async () => {
      process.env.AUTH0_DOMAIN = 'env.eu.auth0.com'
      process.env.AUTH0_AUDIENCE = 'https://env-api.example.com'
      process.env.AUTH0_BASE_URL = 'https://env-proxy.example.com'
      configureAuth0({
        domain: 'cfg.eu.auth0.com',
        audience: 'https://cfg-api.example.com',
        baseUrl: 'https://cfg-proxy.example.com/',
      })
      const claims = { iss: 'https://cfg.eu.auth0.com/', aud: 'https://cfg-api.example.com' }

      await expect(
        verifyAuth0Token(signToken(signingKey, userClaims(claims))),
      ).resolves.toMatchObject({
        iss: 'https://cfg.eu.auth0.com/',
        aud: ['https://cfg-api.example.com'],
      })
      await expect(
        verifyAuth0Token(
          signToken(signingKey, userClaims({ ...claims, aud: 'https://env-api.example.com' })),
        ),
      ).resolves.toBeNull()
      expect(requestedUrls(mockFetch)).toEqual([
        'https://cfg-proxy.example.com/.well-known/jwks.json',
      ])
    })

    it('does not fetch anything by itself', () => {
      configureAuth0({ domain: 'cfg.eu.auth0.com' })

      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('merges partial settings across calls and falls back to env for the rest', async () => {
      delete process.env.AUTH0_DOMAIN
      process.env.AUTH0_AUDIENCE = AUDIENCE
      configureAuth0({ domain: DOMAIN })
      configureAuth0({ baseUrl: 'https://cfg-proxy.example.com' })

      await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).resolves.not.toBeNull()
      await expect(
        verifyAuth0Token(signToken(signingKey, userClaims({ aud: 'https://other.example.com' }))),
      ).resolves.toBeNull()
      expect(requestedUrls(mockFetch)).toEqual([
        'https://cfg-proxy.example.com/.well-known/jwks.json',
      ])
    })

    it('ignores a blank setting instead of letting it hide the env value', async () => {
      configureAuth0({ domain: '  ', audience: '' })

      await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).resolves.toMatchObject({
        iss: ISSUER,
      })
    })

    it('drops the cached keys so new settings take effect', async () => {
      await verifyAuth0Token(signToken(signingKey, userClaims()))

      configureAuth0({ audience: AUDIENCE })
      await verifyAuth0Token(signToken(signingKey, userClaims()))

      expect(mockFetch).toHaveBeenCalledTimes(2)
    })
  })
})

describe('resetAuth0', () => {
  it('clears the cached keys — the next verification fetches them again', async () => {
    await verifyAuth0Token(signToken(signingKey, userClaims()))

    resetAuth0()
    await verifyAuth0Token(signToken(signingKey, userClaims()))

    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('clears configured settings — the environment decides again', async () => {
    delete process.env.AUTH0_DOMAIN
    configureAuth0({ domain: DOMAIN })
    await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).resolves.not.toBeNull()

    resetAuth0()

    await expect(verifyAuth0Token(signToken(signingKey, userClaims()))).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
  })

  it('does not let a fetch that was in flight repopulate the cache', async () => {
    let release: (response: Response) => void = () => undefined
    mockFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    )
    const first = verifyAuth0Token(signToken(signingKey, userClaims()))

    resetAuth0()
    release(jwksResponse(signingKey))
    await expect(first).resolves.not.toBeNull()

    await verifyAuth0Token(signToken(signingKey, userClaims()))
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })
})

describe('secret definitions', () => {
  it('declares the five Auth0 variables, only the domain required', () => {
    expect(externalAuthAuth0SecretDefinitions.map(({ key, required }) => [key, required])).toEqual([
      ['AUTH0_DOMAIN', true],
      ['AUTH0_AUDIENCE', false],
      ['AUTH0_CLIENT_ID', false],
      ['AUTH0_CLIENT_SECRET', false],
      ['AUTH0_BASE_URL', false],
    ])
    expect(externalAuthAuth0SecretDefinitions.map(({ key }) => key)).toEqual([...ENV_KEYS])
  })

  it('gives each one a "<Label> — <instructions>" description, a help URL and an example', () => {
    for (const definition of externalAuthAuth0SecretDefinitions) {
      expect(definition.description).toMatch(/^Auth0 [^—]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\/auth0\.com\/docs\//)
      expect(definition.example).toBeTruthy()
    }
  })

  it('registers them with @molecule/api-secrets at import time', () => {
    for (const definition of externalAuthAuth0SecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })
})

describe('Auth0ApiError', () => {
  it('is a named Error carrying status, code and body — and no middleware tags', () => {
    const body = { statusCode: 403, error: 'Forbidden', errorCode: 'insufficient_scope' }
    const error = new Auth0ApiError({
      status: 403,
      code: 'insufficient_scope',
      message: 'Insufficient scope',
      body,
    })

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('Auth0ApiError')
    expect(error.message).toBe('Auth0 API error 403 (insufficient_scope): Insufficient scope')
    expect(error.status).toBe(403)
    expect(error.code).toBe('insufficient_scope')
    expect(error.body).toBe(body)
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
  })

  it('leaves the code out of the message when there is none', () => {
    const error = new Auth0ApiError({ status: 500, message: 'no response body' })

    expect(error.message).toBe('Auth0 API error 500: no response body')
    expect(error.code).toBeUndefined()
    expect(error.body).toBeUndefined()
  })
})
