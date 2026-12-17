/**
 * Tests for the signing-key side of `@molecule/api-external-auth-firebase`:
 * fetching Google's public keys, caching them, and failing loudly when the
 * key endpoint does.
 *
 * `fetch` is stubbed and every key is generated in memory — no test touches
 * the network.
 *
 * Covers:
 * - the cache: one fetch for many tokens, `Cache-Control: max-age` and its bounds
 * - key rotation: one refetch for an unknown key id, held back by a cooldown
 * - concurrent verifications sharing one fetch
 * - `FIREBASE_JWKS_URL`: the override, the X.509 certificate map, https-only
 * - which published keys are usable
 * - vendor 4xx/5xx and network failures → error + `trackBondFailure`
 */
import { generateKeyPairSync } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  configureFirebase,
  FirebaseAuthApiError,
  getFirebaseSigningKey,
  provider,
  resetFirebase,
} from '../index.js'
import {
  googleError,
  jsonResponse,
  JWKS_URL,
  jwksResponse,
  makeKey,
  NOW_MS,
  PROJECT_ID,
  signToken,
  toCertificatePem,
  toJwk,
} from './fixtures.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const googleKey = makeKey('google-key-1')
const rotatedKey = makeKey('google-key-2')

const ENV_KEYS = [
  'FIREBASE_PROJECT_ID',
  'FIREBASE_WEB_API_KEY',
  'FIREBASE_JWKS_URL',
  'FIREBASE_AUTH_BASE_URL',
] as const

const originalEnv: Record<string, string | undefined> = {}
for (const key of ENV_KEYS) originalEnv[key] = process.env[key]

/**
 * Runs a verification that must reject and returns what it rejected with.
 *
 * @param token - The token to verify.
 * @returns The thrown value.
 */
const rejectionOf = async (token: string): Promise<unknown> => {
  let caught: unknown
  await provider.verifyUserToken(token).catch((error: unknown) => {
    caught = error
  })
  if (caught === undefined) throw new Error('expected the verification to reject')
  return caught
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.useFakeTimers({ toFake: ['Date'], now: NOW_MS })
  resetFirebase()
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.FIREBASE_PROJECT_ID = PROJECT_ID
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

describe('signing-key cache', () => {
  it('fetches the keys once for many verifications', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))
    const token = signToken(googleKey)

    await provider.verifyUserToken(token)
    await provider.verifyUserToken(token)
    await provider.verifyUserToken(token)

    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('keeps the keys for the Cache-Control max-age, then fetches again', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey], 'public, max-age=600'))
    const token = signToken(googleKey)
    await provider.verifyUserToken(token)

    vi.setSystemTime(NOW_MS + 599_000)
    await provider.verifyUserToken(token)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    vi.setSystemTime(NOW_MS + 600_000)
    await expect(provider.verifyUserToken(token)).resolves.not.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('reads max-age among other directives, whatever the case', async () => {
    mockFetch.mockImplementation(async () =>
      jwksResponse([googleKey], 'Public, Max-Age=120, must-revalidate, no-transform'),
    )
    const token = signToken(googleKey)
    await provider.verifyUserToken(token)

    vi.setSystemTime(NOW_MS + 119_000)
    await provider.verifyUserToken(token)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    vi.setSystemTime(NOW_MS + 120_000)
    await provider.verifyUserToken(token)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['no Cache-Control header', null],
    ['a Cache-Control without max-age', 'no-cache, s-maxage=5'],
  ])('keeps the keys for one hour with %s', async (_label, cacheControl) => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey], cacheControl))
    const token = signToken(googleKey)
    await provider.verifyUserToken(token)

    vi.setSystemTime(NOW_MS + 3_599_000)
    await provider.verifyUserToken(token)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    vi.setSystemTime(NOW_MS + 3_600_000)
    await provider.verifyUserToken(token)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('holds max-age=0 to one minute, so it never fetches per token', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey], 'max-age=0'))
    const token = signToken(googleKey)
    await provider.verifyUserToken(token)

    vi.setSystemTime(NOW_MS + 59_000)
    await provider.verifyUserToken(token)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    vi.setSystemTime(NOW_MS + 60_000)
    await provider.verifyUserToken(token)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('holds a huge max-age to 24 hours, so a retired key cannot linger', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey], 'max-age=31536000'))
    await getFirebaseSigningKey(googleKey.kid)

    vi.setSystemTime(NOW_MS + 86_399_000)
    await getFirebaseSigningKey(googleKey.kid)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    vi.setSystemTime(NOW_MS + 86_400_000)
    await getFirebaseSigningKey(googleKey.kid)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('stops trusting a key Google no longer publishes once the cache expires', async () => {
    mockFetch.mockResolvedValueOnce(jwksResponse([googleKey], 'max-age=600'))
    mockFetch.mockResolvedValueOnce(jwksResponse([rotatedKey], 'max-age=600'))
    const token = signToken(googleKey)
    await expect(provider.verifyUserToken(token)).resolves.not.toBeNull()

    vi.setSystemTime(NOW_MS + 600_000)

    await expect(provider.verifyUserToken(token)).resolves.toBeNull()
  })
})

describe('key rotation (unknown key id)', () => {
  it('does not refetch for an unknown key id right after a fetch', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))
    await provider.verifyUserToken(signToken(googleKey))

    vi.setSystemTime(NOW_MS + 29_000)

    await expect(provider.verifyUserToken(signToken(rotatedKey))).resolves.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('refetches once the cooldown has passed and accepts the newly published key', async () => {
    mockFetch.mockResolvedValueOnce(jwksResponse([googleKey]))
    mockFetch.mockResolvedValueOnce(jwksResponse([googleKey, rotatedKey]))
    await provider.verifyUserToken(signToken(googleKey))

    vi.setSystemTime(NOW_MS + 30_000)

    await expect(provider.verifyUserToken(signToken(rotatedKey))).resolves.toEqual({
      userId: 'firebase-uid-123',
      email: 'user@example.com',
    })
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('still refuses the token when the refetch does not publish its key either', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))
    await provider.verifyUserToken(signToken(googleKey))

    vi.setSystemTime(NOW_MS + 30_000)

    await expect(provider.verifyUserToken(signToken(rotatedKey))).resolves.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('restarts the cooldown after each fetch: a flood of unknown key ids costs one fetch', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))
    await provider.verifyUserToken(signToken(googleKey))
    vi.setSystemTime(NOW_MS + 30_000)

    for (let i = 0; i < 5; i++) await provider.verifyUserToken(signToken(rotatedKey))

    expect(mockFetch).toHaveBeenCalledTimes(2)
  })
})

describe('concurrent verifications', () => {
  it('share one key fetch', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))
    const token = signToken(googleKey)

    const users = await Promise.all(
      Array.from({ length: 5 }, () => provider.verifyUserToken(token)),
    )

    expect(users.every((user) => user?.userId === 'firebase-uid-123')).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('all see the failure of the fetch they shared, reported to telemetry once', async () => {
    mockFetch.mockRejectedValueOnce(new Error('fetch failed'))
    const token = signToken(googleKey)

    const outcomes = await Promise.allSettled(
      Array.from({ length: 3 }, () => provider.verifyUserToken(token)),
    )

    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected', 'rejected'])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
  })
})

describe('FIREBASE_JWKS_URL', () => {
  it('fetches the keys from the override instead of Google', async () => {
    process.env.FIREBASE_JWKS_URL = 'https://keys.internal.example/firebase/jwks'
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.not.toBeNull()

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe('https://keys.internal.example/firebase/jwks')
  })

  it('is read on each call: a changed URL is a cache miss', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))
    const token = signToken(googleKey)
    await provider.verifyUserToken(token)

    process.env.FIREBASE_JWKS_URL = 'https://keys.internal.example/firebase/jwks'
    await provider.verifyUserToken(token)

    expect(mockFetch.mock.calls.map(([input]) => String(input))).toEqual([
      JWKS_URL,
      'https://keys.internal.example/firebase/jwks',
    ])
  })

  it("accepts Google's X.509 certificate map as well as a JWK Set", async () => {
    process.env.FIREBASE_JWKS_URL =
      'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
    mockFetch.mockImplementation(async () =>
      jsonResponse(200, {
        [googleKey.kid]: toCertificatePem(googleKey),
        [rotatedKey.kid]: toCertificatePem(rotatedKey),
      }),
    )

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.toEqual({
      userId: 'firebase-uid-123',
      email: 'user@example.com',
    })
    await expect(provider.verifyUserToken(signToken(rotatedKey))).resolves.not.toBeNull()
    // A certificate proves nothing about a token another key signed.
    const forged = signToken({ ...rotatedKey, kid: googleKey.kid })
    await expect(provider.verifyUserToken(forged)).resolves.toBeNull()
  })

  it.each([
    ['plain http to a remote host', 'http://keys.internal.example/jwks'],
    ['a non-http scheme', 'file:///etc/keys.json'],
    ['text that is not a URL', 'not a url'],
  ])('refuses %s before sending anything', async (_label, url) => {
    process.env.FIREBASE_JWKS_URL = url

    await expect(provider.verifyUserToken(signToken(googleKey))).rejects.toThrow(
      'FIREBASE_JWKS_URL must be an https:// URL',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['http://localhost:8080/jwks'],
    ['http://127.0.0.1:8080/jwks'],
    ['http://[::1]:8080/jwks'],
  ])('accepts plain http on the loopback address %s', async (url) => {
    process.env.FIREBASE_JWKS_URL = url
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))

    await expect(provider.verifyUserToken(signToken(googleKey))).resolves.not.toBeNull()
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe(url)
  })

  it('is requested exactly as written, a trailing slash included', async () => {
    process.env.FIREBASE_JWKS_URL = 'https://keys.internal.example/firebase/jwks/'
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))

    await provider.verifyUserToken(signToken(googleKey))

    expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
      'https://keys.internal.example/firebase/jwks/',
    )
  })

  it('can also be set with configureFirebase({ jwksUrl })', async () => {
    configureFirebase({ jwksUrl: 'https://keys.internal.example/firebase/jwks' })
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))

    await provider.verifyUserToken(signToken(googleKey))

    expect(String(mockFetch.mock.calls[0]?.[0])).toBe('https://keys.internal.example/firebase/jwks')
  })
})

describe('getFirebaseSigningKey', () => {
  it('returns the RSA public key for a published key id', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))

    const key = await getFirebaseSigningKey(googleKey.kid)

    expect(key?.type).toBe('public')
    expect(key?.asymmetricKeyType).toBe('rsa')
    expect(key?.equals(googleKey.publicKey)).toBe(true)
  })

  it('returns null for a key id Google does not publish', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))

    await expect(getFirebaseSigningKey('unknown-key')).resolves.toBeNull()
  })

  it('uses only RSA signing keys and skips entries it cannot read', async () => {
    const usable = toJwk(googleKey)
    mockFetch.mockImplementation(async () =>
      jsonResponse(200, {
        keys: [
          'not an object',
          { ...usable, kid: 'elliptic', kty: 'EC' },
          { ...usable, kid: 'encryption', use: 'enc' },
          { ...usable, kid: 'other-alg', alg: 'RS512' },
          { ...usable, kid: 'no-modulus', n: undefined },
          { ...usable, kid: 'bad-exponent', e: 42 },
          { ...usable, kid: 'bad-modulus', n: '' },
          { ...usable, kid: undefined },
          { ...usable, kid: 'bare', alg: undefined, use: undefined },
          usable,
        ],
      }),
    )

    for (const kid of ['elliptic', 'encryption', 'other-alg', 'no-modulus', 'bad-exponent']) {
      await expect(getFirebaseSigningKey(kid)).resolves.toBeNull()
    }
    // createPublicKey reads an empty modulus without complaint; the size floor refuses it.
    await expect(getFirebaseSigningKey('bad-modulus')).resolves.toBeNull()
    await expect(getFirebaseSigningKey('bare')).resolves.not.toBeNull()
    await expect(getFirebaseSigningKey(googleKey.kid)).resolves.not.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('does not trust an RSA key shorter than 2048 bits, in either format', async () => {
    const weakKey = { kid: 'weak-key', ...generateKeyPairSync('rsa', { modulusLength: 1024 }) }
    mockFetch.mockResolvedValueOnce(jwksResponse([weakKey, googleKey]))
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        [weakKey.kid]: toCertificatePem(weakKey),
        [googleKey.kid]: toCertificatePem(googleKey),
      }),
    )

    await expect(provider.verifyUserToken(signToken(weakKey))).resolves.toBeNull()
    await expect(getFirebaseSigningKey(googleKey.kid)).resolves.not.toBeNull()

    resetFirebase()
    await expect(provider.verifyUserToken(signToken(weakKey))).resolves.toBeNull()
    await expect(getFirebaseSigningKey(googleKey.kid)).resolves.not.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('skips certificate-map entries that are not certificates', async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(200, {
        garbage: '-----BEGIN CERTIFICATE-----\nnot base64 der\n-----END CERTIFICATE-----\n',
        text: 'hello',
        number: 7,
        [googleKey.kid]: toCertificatePem(googleKey),
      }),
    )

    await expect(getFirebaseSigningKey('garbage')).resolves.toBeNull()
    await expect(getFirebaseSigningKey('text')).resolves.toBeNull()
    await expect(getFirebaseSigningKey(googleKey.kid)).resolves.not.toBeNull()
  })
})

describe('key endpoint failures', () => {
  it('throws FirebaseAuthApiError for a 5xx and reports it to telemetry', async () => {
    mockFetch.mockResolvedValueOnce(
      googleError(503, 'The service is currently unavailable.', { status: 'UNAVAILABLE' }),
    )

    const error = await rejectionOf(signToken(googleKey))

    expect(error).toBeInstanceOf(FirebaseAuthApiError)
    if (!(error instanceof FirebaseAuthApiError)) throw new Error('unreachable')
    expect(error.status).toBe(503)
    expect(error.code).toBe('UNAVAILABLE')
    expect(error.body).toEqual({
      code: 503,
      message: 'The service is currently unavailable.',
      status: 'UNAVAILABLE',
      reason: undefined,
    })
    expect(error.message).toBe(
      'Firebase Auth API error 503 (UNAVAILABLE) during jwks: The service is currently unavailable.',
    )
    // Not a tagged molecule error: the API middleware must NOT echo Google's status.
    expect('statusCode' in error).toBe(false)
    expect('errorKey' in error).toBe(false)
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'external-auth-firebase',
      operation: 'jwks',
      error: { name: 'FirebaseAuthHttp503' },
      detail: 'UNAVAILABLE',
    })
  })

  it('throws FirebaseAuthApiError for a 4xx with a non-JSON body', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>Not Found</html>', { status: 404 }))

    const error = await rejectionOf(signToken(googleKey))

    expect(error).toBeInstanceOf(FirebaseAuthApiError)
    if (!(error instanceof FirebaseAuthApiError)) throw new Error('unreachable')
    expect(error.status).toBe(404)
    expect(error.code).toBeUndefined()
    expect(error.body).toBeUndefined()
    expect(error.message).toBe('Firebase Auth API error 404 during jwks: <html>Not Found</html>')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'external-auth-firebase',
      operation: 'jwks',
      error: { name: 'FirebaseAuthHttp404' },
      detail: undefined,
    })
  })

  it('says so when an error response has no body at all', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 500 }))

    const error = await rejectionOf(signToken(googleKey))

    expect((error as Error).message).toBe(
      'Firebase Auth API error 500 during jwks: no response body',
    )
  })

  it.each([
    ['an empty key set', { keys: [] }],
    ['a key set with no usable key', { keys: [{ kty: 'EC', kid: 'elliptic' }] }],
    ['an empty object', {}],
    ['a JSON array', []],
  ])('throws when a 200 response holds %s', async (_label, body) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, body))

    const error = await rejectionOf(signToken(googleKey))

    expect(error).toBeInstanceOf(FirebaseAuthApiError)
    expect(error).toMatchObject({ status: 200, code: undefined })
    expect((error as Error).message).toContain('the response held no usable RSA signing keys')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'external-auth-firebase',
      operation: 'jwks',
      error: { name: 'FirebaseAuthHttp200' },
      detail: undefined,
    })
  })

  it('throws when a 200 response is not JSON', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>captive portal</html>', { status: 200 }))

    await expect(rejectionOf(signToken(googleKey))).resolves.toBeInstanceOf(FirebaseAuthApiError)
  })

  it('rethrows a network failure and reports it to telemetry', async () => {
    const networkError = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(networkError)

    const error = await rejectionOf(signToken(googleKey))

    expect(error).toBe(networkError)
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'external-auth-firebase',
      operation: 'jwks',
      error: { name: 'FirebaseAuthError' },
      detail: undefined,
    })
  })

  it('does not cache a failure: the next verification fetches again and succeeds', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    mockFetch.mockResolvedValueOnce(jwksResponse([googleKey]))
    const token = signToken(googleKey)
    await rejectionOf(token)

    await expect(provider.verifyUserToken(token)).resolves.toEqual({
      userId: 'firebase-uid-123',
      email: 'user@example.com',
    })
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('fails loudly, not with null, when expired keys cannot be refreshed', async () => {
    mockFetch.mockResolvedValueOnce(jwksResponse([googleKey], 'max-age=600'))
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    const token = signToken(googleKey)
    await provider.verifyUserToken(token)

    vi.setSystemTime(NOW_MS + 600_000)

    await expect(provider.verifyUserToken(token)).rejects.toThrow('fetch failed')
  })

  it('reports nothing to telemetry when verification succeeds or a token is simply bad', async () => {
    mockFetch.mockImplementation(async () => jwksResponse([googleKey]))

    await provider.verifyUserToken(signToken(googleKey))
    await provider.verifyUserToken(signToken(rotatedKey))
    await provider.verifyUserToken('garbage')

    expect(trackBondFailure).not.toHaveBeenCalled()
  })
})
