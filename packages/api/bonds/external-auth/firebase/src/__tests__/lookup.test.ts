/**
 * Tests for the Identity Toolkit side of `@molecule/api-external-auth-firebase`:
 * the `accounts:lookup` call made for every verified token once
 * `FIREBASE_WEB_API_KEY` is set.
 *
 * `fetch` is stubbed and every key is generated in memory — no test touches
 * the network.
 *
 * Covers:
 * - `hasAccountLookup` and the opt-in: no key, no lookup
 * - the exact request: URL, method, API-key header, JSON body
 * - disabled, deleted and revoked accounts → `null`
 * - Identity Toolkit's own "bad token" answers → `null`, no telemetry
 * - vendor 4xx/5xx and network failures → error + `trackBondFailure`
 * - `FIREBASE_AUTH_BASE_URL` and `lookupFirebaseAccount` used directly
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  configureFirebase,
  FirebaseAuthApiError,
  hasAccountLookup,
  lookupFirebaseAccount,
  provider,
  resetFirebase,
  verifyFirebaseIdToken,
} from '../index.js'
import {
  googleError,
  jsonResponse,
  JWKS_URL,
  jwksResponse,
  LOOKUP_URL,
  lookupResponse,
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

const WEB_API_KEY = 'test-web-api-key'

const ENV_KEYS = [
  'FIREBASE_PROJECT_ID',
  'FIREBASE_WEB_API_KEY',
  'FIREBASE_JWKS_URL',
  'FIREBASE_AUTH_BASE_URL',
] as const

const originalEnv: Record<string, string | undefined> = {}
for (const key of ENV_KEYS) originalEnv[key] = process.env[key]

/**
 * Answers key requests with Google's key set and lookup requests with the
 * given response.
 *
 * @param lookup - Builds the `accounts:lookup` response for each call.
 */
const answerLookupWith = (lookup: () => Response | Promise<Response>): void => {
  mockFetch.mockImplementation(async (input) =>
    String(input).endsWith('/v1/accounts:lookup') ? lookup() : jwksResponse([googleKey]),
  )
}

/**
 * The lookup requests sent so far.
 *
 * @returns Each call's URL and init.
 */
const lookupCalls = (): { url: string; init: RequestInit | undefined }[] =>
  mockFetch.mock.calls
    .map(([input, init]) => ({ url: String(input), init }))
    .filter(({ url }) => url !== JWKS_URL)

/**
 * Runs a call that must reject and returns what it rejected with.
 *
 * @param run - The call.
 * @returns The thrown value.
 */
const rejectionOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  let caught: unknown
  await run().catch((error: unknown) => {
    caught = error
  })
  if (caught === undefined) throw new Error('expected the call to reject')
  return caught
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.useFakeTimers({ toFake: ['Date'], now: NOW_MS })
  resetFirebase()
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.FIREBASE_PROJECT_ID = PROJECT_ID
  process.env.FIREBASE_WEB_API_KEY = WEB_API_KEY
  answerLookupWith(() => lookupResponse())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

describe('hasAccountLookup', () => {
  it('is true with FIREBASE_WEB_API_KEY in the env', () => {
    expect(hasAccountLookup()).toBe(true)
  })

  it('is false without a key, and for an empty one', () => {
    delete process.env.FIREBASE_WEB_API_KEY
    expect(hasAccountLookup()).toBe(false)

    process.env.FIREBASE_WEB_API_KEY = ''
    expect(hasAccountLookup()).toBe(false)
  })

  it('is true when configured explicitly, and never sends a request', () => {
    delete process.env.FIREBASE_WEB_API_KEY
    configureFirebase({ webApiKey: WEB_API_KEY })

    expect(hasAccountLookup()).toBe(true)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('verification without FIREBASE_WEB_API_KEY', () => {
  it('never calls Identity Toolkit', async () => {
    delete process.env.FIREBASE_WEB_API_KEY

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.toEqual({
      userId: 'firebase-uid-123',
      email: 'user@example.com',
    })
    expect(lookupCalls()).toEqual([])
  })
})

describe('verification with FIREBASE_WEB_API_KEY', () => {
  it('POSTs the token to accounts:lookup: exact URL, method, headers and body', async () => {
    const token = signToken(googleKey)

    await provider.verifyUserToken(token)

    expect(lookupCalls()).toHaveLength(1)
    const [{ url, init }] = lookupCalls()
    // The API key travels in a header, never in the URL.
    expect(url).toBe(LOOKUP_URL)
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('error')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    const headers = new Headers(init?.headers)
    expect(headers.get('x-goog-api-key')).toBe(WEB_API_KEY)
    expect(headers.get('content-type')).toBe('application/json')
    expect(JSON.parse(String(init?.body))).toEqual({ idToken: token })
  })

  it("returns the account's current email rather than the token's", async () => {
    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.toEqual({
      userId: 'firebase-uid-123',
      email: 'current@example.com',
    })
  })

  it('returns no email when the account no longer has one', async () => {
    answerLookupWith(() => lookupResponse({ email: undefined, emailVerified: undefined }))

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.toEqual({
      userId: 'firebase-uid-123',
      email: undefined,
    })
  })

  it('looks the account up on every verification (revocation must be seen at once)', async () => {
    const token = signToken(googleKey)

    await provider.verifyUserToken(token)
    await provider.verifyUserToken(token)

    expect(lookupCalls()).toHaveLength(2)
  })

  it('reads the key on each call, so one connected later is used', async () => {
    delete process.env.FIREBASE_WEB_API_KEY
    const token = signToken(googleKey)
    await provider.verifyUserToken(token)
    expect(lookupCalls()).toHaveLength(0)

    process.env.FIREBASE_WEB_API_KEY = 'connected-later'
    await provider.verifyUserToken(token)

    expect(new Headers(lookupCalls()[0]?.init?.headers).get('x-goog-api-key')).toBe(
      'connected-later',
    )
  })

  it.each([
    ['a forged token', () => signToken({ ...attackerKey, kid: googleKey.kid })],
    ['an expired token', () => signToken(googleKey, makeClaims({ exp: NOW_SECONDS - 1 }))],
    ['a malformed token', () => 'not-a-jwt'],
  ])('does not send %s to Identity Toolkit', async (_label, makeToken) => {
    await expect(provider.verifyUserToken(makeToken())).resolves.toBeNull()

    expect(lookupCalls()).toEqual([])
  })

  it('refuses a disabled account', async () => {
    answerLookupWith(() => lookupResponse({ disabled: true }))

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.toBeNull()
  })

  it('refuses a token issued before the account revoked its sessions', async () => {
    // auth_time is NOW - 120; sessions were revoked a minute later.
    answerLookupWith(() => lookupResponse({ validSince: String(NOW_SECONDS - 60) }))

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.toBeNull()
  })

  it('accepts a token issued at or after the revocation time', async () => {
    answerLookupWith(() => lookupResponse({ validSince: String(NOW_SECONDS - 120) }))

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.not.toBeNull()
  })

  it.each([
    ['no validSince', { validSince: undefined }],
    ['a validSince that is not a number', { validSince: 'never' }],
  ])('accepts an account with %s', async (_label, user) => {
    answerLookupWith(() => lookupResponse(user))

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.not.toBeNull()
  })

  it('refuses when Identity Toolkit names a different account than the token', async () => {
    answerLookupWith(() => lookupResponse({ localId: 'someone-else' }))

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.toBeNull()
  })

  it.each([
    ['no users', { kind: 'identitytoolkit#GetAccountInfoResponse' }],
    ['an empty users list', { users: [] }],
    ['a user without a localId', { users: [{ email: 'current@example.com' }] }],
  ])('refuses when the response holds %s', async (_label, body) => {
    answerLookupWith(() => jsonResponse(200, body))

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.toBeNull()
  })

  it.each([['INVALID_ID_TOKEN'], ['TOKEN_EXPIRED'], ['USER_DISABLED'], ['USER_NOT_FOUND']])(
    'treats a 400 %s as a bad token: null, no error, no telemetry',
    async (code) => {
      answerLookupWith(() => googleError(400, code))

      await expect(provider.verifyUserToken(signToken(googleKey))).resolves.toBeNull()
      expect(trackBondFailure).not.toHaveBeenCalled()
    },
  )

  it('returns the account and its verified-email flag from verifyFirebaseIdToken', async () => {
    answerLookupWith(() => lookupResponse({ emailVerified: false }))

    const verified = await verifyFirebaseIdToken(signToken(googleKey))

    expect(verified).toMatchObject({
      userId: 'firebase-uid-123',
      email: 'current@example.com',
      // The account's current state wins over the token's older claim.
      emailVerified: false,
      account: {
        userId: 'firebase-uid-123',
        email: 'current@example.com',
        emailVerified: false,
        disabled: false,
        tokensValidAfter: NOW_SECONDS - 86_400,
      },
    })
    expect(verified?.claims.email).toBe('user@example.com')
  })
})

describe('Identity Toolkit failures', () => {
  it('throws FirebaseAuthApiError for an invalid API key and reports it to telemetry', async () => {
    answerLookupWith(() =>
      googleError(400, 'API key not valid. Please pass a valid API key.', {
        status: 'INVALID_ARGUMENT',
        details: [
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' },
          { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'en-US' },
        ],
      }),
    )

    const error = await rejectionOf(() => provider.verifyUserToken(signToken(googleKey)))

    expect(error).toBeInstanceOf(FirebaseAuthApiError)
    if (!(error instanceof FirebaseAuthApiError)) throw new Error('unreachable')
    expect(error.status).toBe(400)
    expect(error.code).toBe('API_KEY_INVALID')
    expect(error.body).toEqual({
      code: 400,
      message: 'API key not valid. Please pass a valid API key.',
      status: 'INVALID_ARGUMENT',
      reason: 'API_KEY_INVALID',
    })
    expect(error.message).toBe(
      'Firebase Auth API error 400 (API_KEY_INVALID) during lookup: API key not valid. Please pass a valid API key.',
    )
    // Not a tagged molecule error: the API middleware must NOT echo Google's status.
    expect('statusCode' in error).toBe(false)
    expect('errorKey' in error).toBe(false)
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'external-auth-firebase',
      operation: 'lookup',
      error: { name: 'FirebaseAuthHttp400' },
      detail: 'API_KEY_INVALID',
    })
  })

  it('throws for a 403 from a referrer-restricted key', async () => {
    answerLookupWith(() =>
      googleError(403, 'Requests from referer <empty> are blocked.', {
        status: 'PERMISSION_DENIED',
        details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }],
      }),
    )

    const error = await rejectionOf(() => provider.verifyUserToken(signToken(googleKey)))

    expect(error).toMatchObject({ status: 403, code: 'API_KEY_HTTP_REFERRER_BLOCKED' })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'external-auth-firebase',
      operation: 'lookup',
      error: { name: 'FirebaseAuthHttp403' },
      detail: 'API_KEY_HTTP_REFERRER_BLOCKED',
    })
  })

  it('throws for a quota error, reading the code before " : "', async () => {
    answerLookupWith(() => googleError(400, 'TOO_MANY_ATTEMPTS_TRY_LATER : Try again later.'))

    const error = await rejectionOf(() => provider.verifyUserToken(signToken(googleKey)))

    expect(error).toMatchObject({ status: 400, code: 'TOO_MANY_ATTEMPTS_TRY_LATER' })
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
  })

  it('does not mistake a "bad token" code on another status for a bad token', async () => {
    answerLookupWith(() => googleError(500, 'USER_NOT_FOUND'))

    const error = await rejectionOf(() => provider.verifyUserToken(signToken(googleKey)))

    expect(error).toMatchObject({ status: 500, code: 'USER_NOT_FOUND' })
  })

  it('throws for a 5xx with a non-JSON body', async () => {
    answerLookupWith(() => new Response('<html>Bad Gateway</html>', { status: 502 }))

    const error = await rejectionOf(() => provider.verifyUserToken(signToken(googleKey)))

    expect(error).toBeInstanceOf(FirebaseAuthApiError)
    if (!(error instanceof FirebaseAuthApiError)) throw new Error('unreachable')
    expect(error.status).toBe(502)
    expect(error.code).toBeUndefined()
    expect(error.body).toBeUndefined()
    expect(error.message).toBe(
      'Firebase Auth API error 502 during lookup: <html>Bad Gateway</html>',
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'external-auth-firebase',
      operation: 'lookup',
      error: { name: 'FirebaseAuthHttp502' },
      detail: undefined,
    })
  })

  it('rethrows a network failure and reports it to telemetry', async () => {
    const networkError = new TypeError('fetch failed')
    answerLookupWith(() => Promise.reject(networkError))

    const error = await rejectionOf(() => provider.verifyUserToken(signToken(googleKey)))

    expect(error).toBe(networkError)
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'external-auth-firebase',
      operation: 'lookup',
      error: { name: 'FirebaseAuthError' },
      detail: undefined,
    })
  })

  it('never puts the token or the API key in an error message or in telemetry', async () => {
    const token = signToken(googleKey)
    answerLookupWith(() => googleError(403, 'Permission denied.', { status: 'PERMISSION_DENIED' }))

    const error = await rejectionOf(() => provider.verifyUserToken(token))

    const reported = JSON.stringify([
      (error as Error).message,
      vi.mocked(trackBondFailure).mock.calls,
    ])
    expect(reported).not.toContain(token)
    expect(reported).not.toContain(WEB_API_KEY)
  })
})

describe('FIREBASE_AUTH_BASE_URL', () => {
  it('sends the lookup to the override, without a doubled slash', async () => {
    process.env.FIREBASE_AUTH_BASE_URL = 'https://firebase-proxy.internal.example/'

    await provider.verifyUserToken(signToken(googleKey))

    expect(lookupCalls().map(({ url }) => url)).toEqual([
      'https://firebase-proxy.internal.example/v1/accounts:lookup',
    ])
  })

  it('keeps a path prefix on the override', async () => {
    configureFirebase({ baseUrl: 'http://localhost:9099/identitytoolkit.googleapis.com' })

    await provider.verifyUserToken(signToken(googleKey))

    expect(lookupCalls().map(({ url }) => url)).toEqual([
      'http://localhost:9099/identitytoolkit.googleapis.com/v1/accounts:lookup',
    ])
  })

  it('refuses plain http to a remote host before sending the token anywhere', async () => {
    process.env.FIREBASE_AUTH_BASE_URL = 'http://firebase-proxy.internal.example'

    await expect(provider.verifyUserToken(signToken(googleKey))).rejects.toThrow(
      'FIREBASE_AUTH_BASE_URL must be an https:// URL',
    )
    expect(lookupCalls()).toEqual([])
  })
})

describe('lookupFirebaseAccount', () => {
  it('returns the normalized account for a token', async () => {
    const account = await lookupFirebaseAccount('any-id-token')

    expect(account).toEqual({
      userId: 'firebase-uid-123',
      email: 'current@example.com',
      emailVerified: true,
      disabled: false,
      tokensValidAfter: NOW_SECONDS - 86_400,
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(lookupCalls()[0]?.init?.body))).toEqual({ idToken: 'any-id-token' })
  })

  it('returns null when Google rejects the token', async () => {
    answerLookupWith(() => googleError(400, 'INVALID_ID_TOKEN'))

    await expect(lookupFirebaseAccount('any-id-token')).resolves.toBeNull()
  })

  it('throws the tagged config-missing error without FIREBASE_WEB_API_KEY', async () => {
    delete process.env.FIREBASE_WEB_API_KEY

    const error = await rejectionOf(() => lookupFirebaseAccount('any-id-token'))

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toContain('FIREBASE_WEB_API_KEY is not set')
    expect((error as Error).message).toContain('Firebase account lookup is disabled')
    expect(mockFetch).not.toHaveBeenCalled()
    // A missing key is configuration, not a vendor failure.
    expect(trackBondFailure).not.toHaveBeenCalled()
  })
})
