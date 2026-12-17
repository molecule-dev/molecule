/**
 * Tests for `@molecule/api-external-auth-firebase`: the provider contract and
 * the token checks.
 *
 * `fetch` is stubbed and every key is generated in memory — no test touches
 * the network.
 *
 * Covers:
 * - `provider` conformance to the `@molecule/api-external-auth` contract
 * - the happy path (exact key request: URL, method, headers)
 * - every way a token is refused → `null`, never a throw
 * - the missing-`FIREBASE_PROJECT_ID` error and lazy env resolution
 * - the one-time "token is for another project" warning
 * - `configureFirebase` / `resetFirebase`
 * - the public surface: exports, constants, error class, secret definitions
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/api-bond'
import type { ExternalAuthProvider } from '@molecule/api-external-auth'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'
import {
  configureFirebase,
  externalAuthFirebaseSecretDefinitions,
  FIREBASE_AUTH_DEFAULT_BASE_URL,
  FIREBASE_DEFAULT_JWKS_URL,
  FirebaseAuthApiError,
  provider,
  resetFirebase,
  verifyFirebaseIdToken,
} from '../index.js'
import {
  encodeSegment,
  forgeHs256Token,
  JWKS_URL,
  jwksResponse,
  makeClaims,
  makeKey,
  NOW_MS,
  NOW_SECONDS,
  PROJECT_ID,
  signToken,
} from './fixtures.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const googleKey = makeKey('google-key-1')
const attackerKey = makeKey('attacker-key')

const ENV_KEYS = [
  'FIREBASE_PROJECT_ID',
  'FIREBASE_WEB_API_KEY',
  'FIREBASE_JWKS_URL',
  'FIREBASE_AUTH_BASE_URL',
] as const

const originalEnv: Record<string, string | undefined> = {}
for (const key of ENV_KEYS) originalEnv[key] = process.env[key]

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.useFakeTimers({ toFake: ['Date'], now: NOW_MS })
  resetFirebase()
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.FIREBASE_PROJECT_ID = PROJECT_ID
  // Google's key endpoint publishes `googleKey` only.
  mockFetch.mockImplementation(async () => jwksResponse([googleKey]))
  bond('logger', logger)
})

afterEach(() => {
  unbond('logger')
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

describe('provider (ExternalAuthProvider conformance)', () => {
  it('satisfies the @molecule/api-external-auth contract', () => {
    // Type-level conformance (compile error here = broken contract) + shape.
    const conforming: ExternalAuthProvider = provider
    expect(typeof conforming.verifyUserToken).toBe('function')
    expect(Object.keys(provider)).toEqual(['verifyUserToken'])
  })

  it('verifies a Google-signed ID token and returns the mapped user', async () => {
    const user = await provider.verifyUserToken(signToken(googleKey))

    expect(user).toEqual({ userId: 'firebase-uid-123', email: 'user@example.com' })
  })

  it("fetches Google's JWK Set with a plain GET: exact URL, method and headers", async () => {
    await provider.verifyUserToken(signToken(googleKey))

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [input, init] = mockFetch.mock.calls[0] ?? []
    if (!init) throw new Error('fetch was called without an init')
    expect(String(input)).toBe(JWKS_URL)
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(init.body).toBeUndefined()
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const headers = new Headers(init.headers)
    expect(headers.get('accept')).toBe('application/json')
    // Verification needs no credential: nothing secret is sent to the key endpoint.
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('x-goog-api-key')).toBeNull()
  })

  it('omits email when the token has none', async () => {
    const token = signToken(googleKey, makeClaims({ email: undefined, email_verified: undefined }))

    await expect(provider.verifyUserToken(token)).resolves.toEqual({
      userId: 'firebase-uid-123',
      email: undefined,
    })
  })

  it('ignores an email claim that is not a string', async () => {
    const token = signToken(googleKey, makeClaims({ email: 42 }))

    await expect(provider.verifyUserToken(token)).resolves.toEqual({
      userId: 'firebase-uid-123',
      email: undefined,
    })
  })

  it('returns null for an empty token without any request, even when unconfigured', async () => {
    delete process.env.FIREBASE_PROJECT_ID

    await expect(provider.verifyUserToken('')).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns null for a token that is not a string at runtime', async () => {
    const notAString = JSON.parse('{"token":123}') as { token: string }

    await expect(provider.verifyUserToken(notAString.token)).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('missing FIREBASE_PROJECT_ID', () => {
  it('throws the tagged config-missing error naming the key, before any request', async () => {
    delete process.env.FIREBASE_PROJECT_ID

    const error = await provider.verifyUserToken(signToken(googleKey)).then(
      () => undefined,
      (caught: unknown) => caught,
    )

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toContain('FIREBASE_PROJECT_ID is not set')
    expect((error as Error).message).toContain('Firebase ID token verification is disabled')
    // The registered definition supplies where to get the value.
    expect((error as Error).message).toContain(
      'https://console.firebase.google.com/project/_/settings/general',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('treats an empty or whitespace-only value as not set', async () => {
    process.env.FIREBASE_PROJECT_ID = '   '

    await expect(provider.verifyUserToken(signToken(googleKey))).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
  })
})

describe('lazy configuration', () => {
  it('reads FIREBASE_PROJECT_ID on each call, never at import', async () => {
    const token = signToken(googleKey)
    process.env.FIREBASE_PROJECT_ID = 'another-project-99'
    await expect(provider.verifyUserToken(token)).resolves.toBeNull()

    process.env.FIREBASE_PROJECT_ID = PROJECT_ID
    await expect(provider.verifyUserToken(token)).resolves.not.toBeNull()
  })

  it('drops whitespace around a pasted project ID', async () => {
    process.env.FIREBASE_PROJECT_ID = `  ${PROJECT_ID}\n`

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.not.toBeNull()
  })
})

describe('a token that cannot be verified is null, never a throw', () => {
  it.each([
    ['one segment', 'not-a-jwt'],
    ['two segments', 'aaa.bbb'],
    ['four segments', 'aaa.bbb.ccc.ddd'],
    ['an empty segment', 'aaa..ccc'],
    ['characters outside base64url', 'a+a.b/b.c=c'],
    ['a Bearer prefix left on the token', `Bearer ${signToken(googleKey)}`],
    ['a header that is not JSON', `${Buffer.from('nope').toString('base64url')}.e30.c2ln`],
    ['a header that is a JSON array', `${encodeSegment([])}.${encodeSegment({})}.c2ln`],
    [
      'a payload that is not a JSON object',
      `${encodeSegment({ alg: 'RS256', kid: 'google-key-1' })}.${encodeSegment('text')}.c2ln`,
    ],
  ])('refuses %s without fetching keys', async (_label, token) => {
    await expect(provider.verifyUserToken(token)).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['alg none (an Auth emulator token)', { alg: 'none' }],
    ['alg HS256', { alg: 'HS256' }],
    ['alg RS512', { alg: 'RS512' }],
    ['no alg', { alg: undefined }],
    ['no kid', { kid: undefined }],
    ['an empty kid', { kid: '' }],
    ['a numeric kid', { kid: 7 }],
  ])('refuses a header with %s without fetching keys', async (_label, header) => {
    const token = signToken(googleKey, makeClaims(), header)

    await expect(provider.verifyUserToken(token)).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses an unsigned token whose signature segment is missing', async () => {
    const unsigned = `${encodeSegment({ alg: 'none' })}.${encodeSegment(makeClaims())}.`

    await expect(provider.verifyUserToken(unsigned)).resolves.toBeNull()
  })

  it('refuses an HS256 token signed with the public key as the secret', async () => {
    await expect(provider.verifyUserToken(forgeHs256Token(googleKey))).resolves.toBeNull()
  })

  it("refuses a token signed by another key under Google's key id", async () => {
    const forged = signToken({ ...attackerKey, kid: googleKey.kid })

    await expect(provider.verifyUserToken(forged)).resolves.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('refuses a token whose key id Google does not publish', async () => {
    await expect(provider.verifyUserToken(signToken(attackerKey))).resolves.toBeNull()
  })

  it('refuses a token whose payload was changed after signing', async () => {
    const [header, , signature] = signToken(googleKey).split('.')
    const tampered = `${header}.${encodeSegment(makeClaims({ sub: 'someone-else' }))}.${signature}`

    await expect(provider.verifyUserToken(tampered)).resolves.toBeNull()
  })

  it('refuses a token whose signature was truncated', async () => {
    const token = signToken(googleKey)

    await expect(provider.verifyUserToken(token.slice(0, -8))).resolves.toBeNull()
  })

  it.each([
    ['an audience for another project', { aud: 'another-project-99' }],
    ['an issuer for another project', { iss: 'https://securetoken.google.com/another-project-99' }],
    ['an issuer on another host', { iss: `https://evil.example/${PROJECT_ID}` }],
    ['a session-cookie issuer', { iss: `https://session.firebase.google.com/${PROJECT_ID}` }],
    ['an audience array', { aud: [PROJECT_ID] }],
    ['no sub', { sub: undefined }],
    ['an empty sub', { sub: '' }],
    ['a sub longer than 128 characters', { sub: 'u'.repeat(129) }],
    ['a numeric sub', { sub: 12345 }],
    ['an exp in the past', { exp: NOW_SECONDS - 1 }],
    ['an exp equal to now', { exp: NOW_SECONDS }],
    ['no exp', { exp: undefined }],
    ['an exp that is a string', { exp: String(NOW_SECONDS + 3600) }],
    ['an iat beyond the allowed clock skew', { iat: NOW_SECONDS + 61 }],
    ['no iat', { iat: undefined }],
    ['an auth_time beyond the allowed clock skew', { auth_time: NOW_SECONDS + 61 }],
    ['no auth_time', { auth_time: undefined }],
    ['an auth_time that is a string', { auth_time: 'yesterday' }],
  ])('refuses a correctly signed token with %s', async (_label, overrides) => {
    const token = signToken(googleKey, makeClaims(overrides))

    await expect(provider.verifyUserToken(token)).resolves.toBeNull()
  })

  it.each([
    ['a sub of exactly 128 characters', { sub: 'u'.repeat(128) }, 'u'.repeat(128)],
    ['an iat within the allowed clock skew', { iat: NOW_SECONDS + 60 }, 'firebase-uid-123'],
    [
      'an auth_time within the allowed clock skew',
      { auth_time: NOW_SECONDS + 60 },
      'firebase-uid-123',
    ],
    ['an exp one second away', { exp: NOW_SECONDS + 1 }, 'firebase-uid-123'],
  ])('accepts %s', async (_label, overrides, userId) => {
    const token = signToken(googleKey, makeClaims(overrides))

    await expect(provider.verifyUserToken(token)).resolves.toMatchObject({ userId })
  })

  it('refuses a token once the clock passes its exp', async () => {
    const token = signToken(googleKey, makeClaims({ exp: NOW_SECONDS + 10 }))
    await expect(provider.verifyUserToken(token)).resolves.not.toBeNull()

    vi.setSystemTime(NOW_MS + 10_000)

    await expect(provider.verifyUserToken(token)).resolves.toBeNull()
  })
})

describe('verifyFirebaseIdToken', () => {
  it('returns the identity with the verified claims, custom claims included', async () => {
    const claims = makeClaims({ admin: true, firebase: { sign_in_provider: 'password' } })

    const verified = await verifyFirebaseIdToken(signToken(googleKey, claims))

    expect(verified).toEqual({
      userId: 'firebase-uid-123',
      email: 'user@example.com',
      emailVerified: true,
      claims,
      account: undefined,
    })
  })

  it('reports an unverified email as such', async () => {
    const token = signToken(googleKey, makeClaims({ email_verified: false }))

    await expect(verifyFirebaseIdToken(token)).resolves.toMatchObject({
      email: 'user@example.com',
      emailVerified: false,
    })
  })

  it('treats a missing or non-boolean email_verified as unverified', async () => {
    const token = signToken(googleKey, makeClaims({ email_verified: 'true' }))

    const verified = await verifyFirebaseIdToken(token)

    if (!verified) throw new Error('expected the token to verify')
    expect(verified.emailVerified).toBe(false)
    expect(verified.claims.email_verified).toBeUndefined()
  })

  it('returns null for a bad token, like the provider', async () => {
    await expect(verifyFirebaseIdToken(signToken(attackerKey))).resolves.toBeNull()
    await expect(verifyFirebaseIdToken('')).resolves.toBeNull()
  })
})

describe('project mismatch warning', () => {
  const otherProjectClaims = makeClaims({
    aud: 'another-project-99',
    iss: 'https://securetoken.google.com/another-project-99',
  })

  it('names both projects once when a genuine token is for another project', async () => {
    const token = signToken(googleKey, otherProjectClaims)

    await expect(provider.verifyUserToken(token)).resolves.toBeNull()
    await expect(provider.verifyUserToken(token)).resolves.toBeNull()

    expect(logger.warn).toHaveBeenCalledTimes(1)
    const [message] = logger.warn.mock.calls[0] ?? []
    expect(message).toContain('"another-project-99"')
    expect(message).toContain(`FIREBASE_PROJECT_ID is "${PROJECT_ID}"`)
  })

  it('stays silent for a forged token, whatever project it claims', async () => {
    await provider.verifyUserToken(
      signToken({ ...attackerKey, kid: googleKey.kid }, otherProjectClaims),
    )

    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('stays silent when the token is for the configured project but expired', async () => {
    await provider.verifyUserToken(signToken(googleKey, makeClaims({ exp: NOW_SECONDS - 5 })))

    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('never logs an audience that is not shaped like a project ID', async () => {
    const token = signToken(googleKey, makeClaims({ aud: 'x"\n injected log line' }))

    await expect(provider.verifyUserToken(token)).resolves.toBeNull()
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('warns again after the configuration changes', async () => {
    const token = signToken(googleKey, otherProjectClaims)
    await provider.verifyUserToken(token)

    configureFirebase({ projectId: 'third-project-77' })
    await provider.verifyUserToken(token)

    expect(logger.warn).toHaveBeenCalledTimes(2)
  })
})

describe('configureFirebase', () => {
  it('uses an explicit projectId, winning over the env var', async () => {
    process.env.FIREBASE_PROJECT_ID = 'another-project-99'
    configureFirebase({ projectId: PROJECT_ID })

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.not.toBeNull()
  })

  it('does not fetch anything eagerly', () => {
    configureFirebase({ projectId: PROJECT_ID, jwksUrl: 'https://keys.example/jwks' })

    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('merges partial settings across calls', async () => {
    delete process.env.FIREBASE_PROJECT_ID
    configureFirebase({ projectId: PROJECT_ID })
    configureFirebase({ jwksUrl: 'https://keys.example/jwks' })

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.not.toBeNull()
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe('https://keys.example/jwks')
  })

  it('drops the cached keys so new settings take effect', async () => {
    const token = signToken(googleKey)
    await provider.verifyUserToken(token)

    configureFirebase({ projectId: PROJECT_ID })
    await provider.verifyUserToken(token)

    expect(mockFetch).toHaveBeenCalledTimes(2)
  })
})

describe('resetFirebase', () => {
  it('clears configured settings — the environment decides again', async () => {
    delete process.env.FIREBASE_PROJECT_ID
    configureFirebase({ projectId: PROJECT_ID })
    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.not.toBeNull()

    resetFirebase()

    await expect(provider.verifyUserToken(signToken(googleKey))).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
  })

  it('clears the cached keys — the next verification fetches them again', async () => {
    const token = signToken(googleKey)
    await provider.verifyUserToken(token)

    resetFirebase()
    await provider.verifyUserToken(token)

    expect(mockFetch).toHaveBeenCalledTimes(2)
  })
})

describe('public surface', () => {
  it('exports exactly the documented names', () => {
    expect(Object.keys(barrel).sort()).toEqual([
      'FIREBASE_AUTH_DEFAULT_BASE_URL',
      'FIREBASE_DEFAULT_JWKS_URL',
      'FirebaseAuthApiError',
      'configureFirebase',
      'externalAuthFirebaseSecretDefinitions',
      'getFirebaseSigningKey',
      'hasAccountLookup',
      'lookupFirebaseAccount',
      'provider',
      'resetFirebase',
      'verifyFirebaseIdToken',
    ])
  })

  it("exports Google's default endpoints as constants", () => {
    expect(FIREBASE_DEFAULT_JWKS_URL).toBe(
      'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
    )
    expect(FIREBASE_AUTH_DEFAULT_BASE_URL).toBe('https://identitytoolkit.googleapis.com')
  })

  it('FirebaseAuthApiError carries status, code and body, and no middleware tags', () => {
    const body = { code: 400, message: 'INVALID_ID_TOKEN', status: undefined, reason: undefined }

    const error = new FirebaseAuthApiError('lookup', 400, body, 'unused detail')

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('FirebaseAuthApiError')
    expect(error.status).toBe(400)
    expect(error.code).toBe('INVALID_ID_TOKEN')
    expect(error.body).toBe(body)
    expect(error.message).toBe(
      'Firebase Auth API error 400 (INVALID_ID_TOKEN) during lookup: INVALID_ID_TOKEN',
    )
    expect('statusCode' in error).toBe(false)
    expect('errorKey' in error).toBe(false)
  })

  it.each([
    [
      'the code before " : " in a message',
      { message: 'TOO_MANY_ATTEMPTS_TRY_LATER : slow down' },
      'TOO_MANY_ATTEMPTS_TRY_LATER',
    ],
    [
      'the detail reason when the message is prose',
      { message: 'API key not valid.', status: 'INVALID_ARGUMENT', reason: 'API_KEY_INVALID' },
      'API_KEY_INVALID',
    ],
    [
      'the canonical status when there is no reason',
      { message: 'Permission denied.', status: 'PERMISSION_DENIED' },
      'PERMISSION_DENIED',
    ],
    ['nothing when the body names no code', { message: 'Something broke.' }, undefined],
  ])('FirebaseAuthApiError takes its code from %s', (_label, body, code) => {
    expect(new FirebaseAuthApiError('lookup', 400, body, 'detail').code).toBe(code)
  })

  it('FirebaseAuthApiError falls back to the detail when there is no body', () => {
    const error = new FirebaseAuthApiError('jwks', 502, undefined, '<html>Bad Gateway</html>')

    expect(error.code).toBeUndefined()
    expect(error.body).toBeUndefined()
    expect(error.message).toBe('Firebase Auth API error 502 during jwks: <html>Bad Gateway</html>')
  })
})

describe('secret definitions', () => {
  it('declares the three secrets, only the project ID required', () => {
    expect(
      externalAuthFirebaseSecretDefinitions.map(({ key, required }) => ({ key, required })),
    ).toEqual([
      { key: 'FIREBASE_PROJECT_ID', required: true },
      { key: 'FIREBASE_WEB_API_KEY', required: false },
      { key: 'FIREBASE_JWKS_URL', required: false },
    ])
  })

  it('gives every secret a "<Label> — <instructions>" description, a help URL and an example', () => {
    for (const definition of externalAuthFirebaseSecretDefinitions) {
      expect(definition.description).toMatch(/^Firebase [^—]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\//)
      expect(definition.example).toBeTruthy()
    }
  })

  it('registers them with the runtime secrets registry at import', () => {
    for (const definition of externalAuthFirebaseSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })
})
