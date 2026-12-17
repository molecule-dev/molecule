/**
 * Tests for `verifySessionToken()`: RS256 Clerk session token verification.
 *
 * The global `fetch` is mocked and every token is signed with a real RSA key
 * generated with `node:crypto` — no test ever touches the network.
 *
 * Covers:
 * - A valid RS256 token → the full session (user, session, Organization v1/v2,
 *   issuer, `azp`, expiry, every claim)
 * - Algorithm confusion: `none`, `HS256` signed with the public key, other
 *   algorithms, `typ` other than `JWT`, a missing `kid`
 * - Time claims: `exp` (expired, missing, malformed, within skew), `nbf`,
 *   `iat`, a configured clock skew
 * - `iss` match / mismatch (trailing slash tolerated, explicit `issuer`
 *   override, unmatched with only a secret key)
 * - `azp` allowlist match / mismatch / missing, unchecked when unset
 * - `sub` must be a Clerk user id; `sts: pending` rejected unless accepted
 * - Malformed segments and tampered signatures → `null`, never a throw
 * - Missing config → 503 `config.notConfigured`, reported once
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import { ClerkApiError, configureClerk, resetClerk, verifySessionToken } from '../index.js'
import {
  APP_ORIGIN,
  BACKEND_JWKS_URL,
  clearClerkEnv,
  encodeSegment,
  FAPI_JWKS_URL,
  type FetchMock,
  forgeHs256Token,
  ISSUER,
  jsonResponse,
  jwksResponse,
  makeKey,
  nowSeconds,
  PUBLISHABLE_KEY,
  requestedUrls,
  restoreClerkEnv,
  SECRET_KEY,
  sessionClaims,
  signToken,
  USER_ID,
} from './fixtures.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch: FetchMock = vi.fn()
const trackBondFailureMock = vi.mocked(trackBondFailure)

const signingKey = makeKey('key-current')
/** A different key pair that claims the instance key's id. */
const impostorKey = makeKey('key-current')

/** A fixed point in time, in milliseconds since the Unix epoch. */
const T0 = 1_750_000_000_000

/**
 * Signs a session token with the instance key.
 * @param overrides - Claims to add, replace or (with `undefined`) remove.
 * @param header - Header fields to add or replace.
 * @returns The token.
 */
const token = (
  overrides: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): string => signToken(signingKey, sessionClaims(overrides), header)

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  resetClerk()
  clearClerkEnv()
  process.env.CLERK_PUBLISHABLE_KEY = PUBLISHABLE_KEY
  mockFetch.mockImplementation(async () => jwksResponse(signingKey))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

afterAll(() => {
  resetClerk()
  restoreClerkEnv()
})

describe('verifySessionToken — a valid token', () => {
  it('verifies an RS256 session token and returns the whole session', async () => {
    const claims = sessionClaims({ o: { id: 'org_2xyz', rol: 'admin', slg: 'acme' }, plan: 'pro' })

    const session = await verifySessionToken(signToken(signingKey, claims))

    expect(session).toStrictEqual({
      userId: USER_ID,
      sessionId: 'sess_2abc',
      email: undefined,
      organizationId: 'org_2xyz',
      issuer: ISSUER,
      authorizedParty: APP_ORIGIN,
      expiresAt: nowSeconds() + 60,
      claims,
    })
    expect(requestedUrls(mockFetch)).toStrictEqual([FAPI_JWKS_URL])
    expect(trackBondFailureMock).not.toHaveBeenCalled()
  })

  it('reads the Organization from a version 1 org_id claim', async () => {
    const session = await verifySessionToken(token({ v: undefined, org_id: 'org_v1' }))

    expect(session?.organizationId).toBe('org_v1')
  })

  it('returns the email claim when it holds an address, and drops one that does not', async () => {
    expect(await verifySessionToken(token({ email: 'ada@example.com' }))).toMatchObject({
      userId: USER_ID,
      email: 'ada@example.com',
    })
    // An unfilled template placeholder or a non-string is not an address.
    expect(
      await verifySessionToken(token({ email: '{{user.primary_email_address}}' })),
    ).toMatchObject({
      userId: USER_ID,
      email: undefined,
    })
    expect(await verifySessionToken(token({ email: 42 }))).toMatchObject({
      userId: USER_ID,
      email: undefined,
    })
  })

  it('accepts a token without typ, nbf, iat, sid or azp', async () => {
    const session = await verifySessionToken(
      token({ nbf: undefined, iat: undefined, sid: undefined, azp: undefined }, { typ: undefined }),
    )

    expect(session).toMatchObject({
      userId: USER_ID,
      sessionId: undefined,
      authorizedParty: undefined,
    })
  })

  it('reuses the cached JWKS across tokens', async () => {
    await verifySessionToken(token())
    await verifySessionToken(token({ sid: 'sess_other' }))

    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})

describe('verifySessionToken — algorithm confusion and header checks', () => {
  it('rejects alg "none" with or without a signature, without fetching keys', async () => {
    const unsigned = `${encodeSegment({ alg: 'none', typ: 'JWT', kid: 'key-current' })}.${encodeSegment(sessionClaims())}`
    const withRealSignature = `${unsigned}.${token().split('.')[2]}`

    expect(await verifySessionToken(`${unsigned}.`)).toBeNull()
    expect(await verifySessionToken(unsigned)).toBeNull()
    expect(await verifySessionToken(withRealSignature)).toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects an HS256 token whose HMAC secret is the public key', async () => {
    expect(await verifySessionToken(forgeHs256Token(signingKey, sessionClaims()))).toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(['HS256', 'RS384', 'RS512', 'PS256', 'ES256', 'rs256', ''])(
    'rejects a header claiming alg %j even with a valid RS256 signature',
    async (alg) => {
      expect(await verifySessionToken(token({}, { alg }))).toBeNull()
    },
  )

  it('rejects a header without alg', async () => {
    expect(await verifySessionToken(token({}, { alg: undefined }))).toBeNull()
  })

  it('rejects an OAuth access token (typ at+jwt) and any typ other than JWT', async () => {
    expect(await verifySessionToken(token({}, { typ: 'at+jwt' }))).toBeNull()
    expect(await verifySessionToken(token({}, { typ: 'jwt+custom' }))).toBeNull()
  })

  it('rejects a header without a kid, or with a non-string kid', async () => {
    expect(await verifySessionToken(token({}, { kid: undefined }))).toBeNull()
    expect(await verifySessionToken(token({}, { kid: 7 }))).toBeNull()
    expect(await verifySessionToken(token({}, { kid: '' }))).toBeNull()
  })

  it('rejects a kid the instance does not publish', async () => {
    expect(await verifySessionToken(token({}, { kid: 'key-unknown' }))).toBeNull()
  })
})

describe('verifySessionToken — time claims', () => {
  it('rejects an expired token', async () => {
    expect(await verifySessionToken(token({ exp: nowSeconds() - 60 }))).toBeNull()
  })

  it('tolerates 5 seconds of clock skew on exp by default', async () => {
    expect(await verifySessionToken(token({ exp: nowSeconds() - 4 }))).not.toBeNull()
    expect(await verifySessionToken(token({ exp: nowSeconds() - 5 }))).toBeNull()
  })

  it('honors a configured clock skew, zero included', async () => {
    configureClerk({ clockSkewSeconds: 0 })
    expect(await verifySessionToken(token({ exp: nowSeconds() }))).toBeNull()
    expect(await verifySessionToken(token({ exp: nowSeconds() + 1 }))).not.toBeNull()

    configureClerk({ clockSkewSeconds: 120 })
    expect(await verifySessionToken(token({ exp: nowSeconds() - 100 }))).not.toBeNull()
  })

  it('falls back to the default skew for a negative or non-finite setting', async () => {
    configureClerk({ clockSkewSeconds: -10 })
    expect(await verifySessionToken(token({ exp: nowSeconds() - 4 }))).not.toBeNull()

    configureClerk({ clockSkewSeconds: Number.POSITIVE_INFINITY })
    expect(await verifySessionToken(token({ exp: nowSeconds() - 6 }))).toBeNull()
  })

  it.each([
    ['missing', undefined],
    ['a string', '9999999999'],
    ['NaN-like null', null],
  ])('rejects a token whose exp is %s', async (_label, exp) => {
    expect(await verifySessionToken(token({ exp }))).toBeNull()
  })

  it('rejects a token that is not valid yet (nbf), beyond the skew', async () => {
    expect(await verifySessionToken(token({ nbf: nowSeconds() + 30 }))).toBeNull()
    expect(await verifySessionToken(token({ nbf: nowSeconds() + 4 }))).not.toBeNull()
    expect(await verifySessionToken(token({ nbf: 'soon' }))).toBeNull()
  })

  it('rejects a token issued in the future (iat), beyond the skew', async () => {
    expect(await verifySessionToken(token({ iat: nowSeconds() + 30 }))).toBeNull()
    expect(await verifySessionToken(token({ iat: nowSeconds() + 4 }))).not.toBeNull()
    expect(await verifySessionToken(token({ iat: 'now' }))).toBeNull()
  })

  it('stops verifying a token once the clock passes its exp', async () => {
    const shortLived = token({ exp: nowSeconds() + 60 })
    expect(await verifySessionToken(shortLived)).not.toBeNull()

    vi.setSystemTime(T0 + 66_000)
    expect(await verifySessionToken(shortLived)).toBeNull()
  })
})

describe('verifySessionToken — issuer', () => {
  it('rejects a token issued by another Clerk instance', async () => {
    expect(await verifySessionToken(token({ iss: 'https://clerk.other-app.com' }))).toBeNull()
    expect(
      await verifySessionToken(token({ iss: 'https://clerk.example.com.evil.dev' })),
    ).toBeNull()
    expect(await verifySessionToken(token({ iss: 'http://clerk.example.com' }))).toBeNull()
  })

  it('matches the issuer with a trailing slash', async () => {
    expect(await verifySessionToken(token({ iss: `${ISSUER}/` }))).toMatchObject({
      issuer: `${ISSUER}/`,
    })
  })

  it('rejects a token without iss, or with a non-string iss', async () => {
    expect(await verifySessionToken(token({ iss: undefined }))).toBeNull()
    expect(await verifySessionToken(token({ iss: 42 }))).toBeNull()
  })

  it('matches an explicitly configured issuer instead of the publishable key host', async () => {
    configureClerk({ issuer: 'https://clerk.custom-domain.dev' })

    expect(await verifySessionToken(token())).toBeNull()
    expect(
      await verifySessionToken(token({ iss: 'https://clerk.custom-domain.dev' })),
    ).not.toBeNull()
  })

  it('does not match iss with only a secret key, the signature still binding the token', async () => {
    delete process.env.CLERK_PUBLISHABLE_KEY
    process.env.CLERK_SECRET_KEY = SECRET_KEY

    expect(await verifySessionToken(token({ iss: 'https://clerk.anything.dev' }))).not.toBeNull()
    expect(requestedUrls(mockFetch)).toStrictEqual([BACKEND_JWKS_URL])
    expect(await verifySessionToken(signToken(impostorKey, sessionClaims()))).toBeNull()
  })
})

describe('verifySessionToken — authorized parties (azp)', () => {
  beforeEach(() => {
    configureClerk({ authorizedParties: [`${APP_ORIGIN}/`, ' https://admin.example.com '] })
  })

  it('accepts a token minted by a listed origin (configured with slashes and spaces)', async () => {
    expect(await verifySessionToken(token())).toMatchObject({ authorizedParty: APP_ORIGIN })
    expect(await verifySessionToken(token({ azp: 'https://admin.example.com' }))).not.toBeNull()
  })

  it('rejects a token minted by another origin', async () => {
    expect(await verifySessionToken(token({ azp: 'https://evil.example.com' }))).toBeNull()
    expect(await verifySessionToken(token({ azp: `${APP_ORIGIN}.evil.dev` }))).toBeNull()
  })

  it('rejects a token without azp once origins are configured', async () => {
    expect(await verifySessionToken(token({ azp: undefined }))).toBeNull()
  })

  it('rejects a non-string azp', async () => {
    expect(await verifySessionToken(token({ azp: [APP_ORIGIN] }))).toBeNull()
  })

  it('does not check azp when no origins are configured', async () => {
    configureClerk({ authorizedParties: [] })

    expect(await verifySessionToken(token({ azp: 'https://anywhere.example.com' }))).not.toBeNull()
    expect(await verifySessionToken(token({ azp: undefined }))).not.toBeNull()
    expect(await verifySessionToken(token({ azp: 7 }))).toBeNull()
  })

  it('ignores blank configured origins', async () => {
    configureClerk({ authorizedParties: ['  ', ''] })

    expect(await verifySessionToken(token({ azp: undefined }))).not.toBeNull()
  })
})

describe('verifySessionToken — subject and session status', () => {
  it.each([
    ['a machine token subject', 'mch_2abc'],
    ['an Organization id', 'org_2abc'],
    ['a bare prefix', 'user_'],
    ['an empty string', ''],
    ['a number', 12],
  ])('rejects %s as sub', async (_label, sub) => {
    expect(await verifySessionToken(token({ sub }))).toBeNull()
  })

  it('rejects a token without sub', async () => {
    expect(await verifySessionToken(token({ sub: undefined }))).toBeNull()
  })

  it('rejects a pending session unless pending sessions are accepted', async () => {
    expect(await verifySessionToken(token({ sts: 'pending' }))).toBeNull()

    configureClerk({ acceptPendingSessions: true })
    expect(await verifySessionToken(token({ sts: 'pending' }))).toMatchObject({ userId: USER_ID })
  })
})

describe('verifySessionToken — malformed and tampered tokens', () => {
  it.each([
    ['an empty string', ''],
    ['one segment', 'abc'],
    ['two segments', 'abc.def'],
    ['four segments', 'a.b.c.d'],
    ['an empty segment', 'abc..def'],
    ['standard base64 characters', 'ab+c.de/f.gh='],
    ['whitespace', 'abc. def.ghi'],
    ['a Bearer prefix left on', `Bearer ${signToken(signingKey, { sub: USER_ID })}`],
  ])('returns null for %s', async (_label, value) => {
    expect(await verifySessionToken(value)).toBeNull()
  })

  it('returns null for a header or payload that is not a JSON object', async () => {
    const valid = token().split('.')
    const notJson = Buffer.from('not json').toString('base64url')
    const array = encodeSegment([1, 2])
    const scalar = encodeSegment('string')

    expect(await verifySessionToken(`${notJson}.${valid[1]}.${valid[2]}`)).toBeNull()
    expect(await verifySessionToken(`${valid[0]}.${notJson}.${valid[2]}`)).toBeNull()
    expect(await verifySessionToken(`${array}.${valid[1]}.${valid[2]}`)).toBeNull()
    expect(await verifySessionToken(`${valid[0]}.${scalar}.${valid[2]}`)).toBeNull()
    expect(await verifySessionToken(`${valid[0]}.${encodeSegment(null)}.${valid[2]}`)).toBeNull()
  })

  it('returns null for a non-string token', async () => {
    expect(await verifySessionToken(undefined as unknown as string)).toBeNull()
    expect(await verifySessionToken(42 as unknown as string)).toBeNull()
  })

  it('rejects a payload changed after signing', async () => {
    const [header, , signature] = token().split('.')
    const escalated = encodeSegment(sessionClaims({ sub: 'user_admin' }))

    expect(await verifySessionToken(`${header}.${escalated}.${signature}`)).toBeNull()
  })

  it('rejects a header changed after signing', async () => {
    const [, payload, signature] = token().split('.')
    const header = encodeSegment({ alg: 'RS256', kid: 'key-current' })

    expect(await verifySessionToken(`${header}.${payload}.${signature}`)).toBeNull()
  })

  it('rejects a flipped signature byte and a truncated signature', async () => {
    const [header, payload, signature] = token().split('.')
    const bytes = Buffer.from(signature, 'base64url')
    bytes[10] ^= 0xff

    expect(
      await verifySessionToken(`${header}.${payload}.${bytes.toString('base64url')}`),
    ).toBeNull()
    expect(await verifySessionToken(`${header}.${payload}.${signature.slice(0, 40)}`)).toBeNull()
  })

  it('rejects a token signed by a key that merely claims the instance kid', async () => {
    expect(await verifySessionToken(signToken(impostorKey, sessionClaims()))).toBeNull()
  })

  it('never throws or reports for a bad token', async () => {
    await verifySessionToken('garbage')
    await verifySessionToken(forgeHs256Token(signingKey, sessionClaims()))
    await verifySessionToken(token({ exp: 0 }))

    expect(trackBondFailureMock).not.toHaveBeenCalled()
  })
})

describe('verifySessionToken — configuration and vendor failures', () => {
  it('throws config.notConfigured naming CLERK_PUBLISHABLE_KEY when nothing is configured, and reports it', async () => {
    delete process.env.CLERK_PUBLISHABLE_KEY

    const error = await verifySessionToken(token()).catch((caught: unknown) => caught)

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(/^CLERK_PUBLISHABLE_KEY is not set/)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailureMock).toHaveBeenCalledTimes(1)
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'verifyToken',
      error: { name: 'ClerkNotConfigured' },
    })
  })

  it('reports an unusable setting before looking at the token', async () => {
    process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_garbage'

    await expect(verifySessionToken('not-even-a-jwt')).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
  })

  it('reads env lazily, on each call', async () => {
    delete process.env.CLERK_PUBLISHABLE_KEY
    await expect(verifySessionToken(token())).rejects.toThrow(/CLERK_PUBLISHABLE_KEY/)

    process.env.CLERK_PUBLISHABLE_KEY = PUBLISHABLE_KEY
    expect(await verifySessionToken(token())).not.toBeNull()
  })

  it('rejects with ClerkApiError when the JWKS fetch fails', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(500, { errors: [{ code: 'internal', message: 'Boom' }] }),
    )

    await expect(verifySessionToken(token())).rejects.toBeInstanceOf(ClerkApiError)
    expect(trackBondFailureMock).toHaveBeenCalledWith({
      bond: 'external-auth-clerk',
      operation: 'getJwks',
      error: { name: 'ClerkHttp500' },
    })
  })
})
