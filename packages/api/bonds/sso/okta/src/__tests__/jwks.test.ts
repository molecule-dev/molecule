/**
 * Tests for the Okta JWKS cache: caching, rotation refetch with a cooldown,
 * shared in-flight requests and the key filter.
 *
 * @module
 */

import { generateKeyPairSync } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { OktaApiError } from '../client.js'
import {
  clearOktaJwksCache,
  getOktaSigningKey,
  OKTA_JWKS_CACHE_TTL_MS,
  OKTA_JWKS_REFRESH_COOLDOWN_MS,
} from '../jwks.js'
import {
  failureOf,
  jsonResponse,
  jwkOf,
  KEYS_URL,
  keysResponse,
  mockFetch,
  otherKey,
  signingKey,
} from './helpers.js'

const T0 = 1_800_000_000_000

describe('@molecule/api-sso-okta JWKS cache', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    clearOktaJwksCache()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('fetches the JWKS once and serves the key from cache within the TTL', async () => {
    mockFetch.mockImplementation(async () => keysResponse())

    const first = await getOktaSigningKey(KEYS_URL, 'kid-current', T0)
    const second = await getOktaSigningKey(KEYS_URL, 'kid-current', T0 + OKTA_JWKS_CACHE_TTL_MS - 1)

    expect(first?.equals(signingKey.publicKey)).toBe(true)
    expect(second).toBe(first)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0] ?? []
    expect(String(url)).toBe(KEYS_URL)
    expect(init?.redirect).toBe('error')
    expect(OKTA_JWKS_CACHE_TTL_MS).toBe(3_600_000)
  })

  it('fetches again once the TTL has passed', async () => {
    mockFetch.mockImplementation(async () => keysResponse())

    await getOktaSigningKey(KEYS_URL, 'kid-current', T0)
    await getOktaSigningKey(KEYS_URL, 'kid-current', T0 + OKTA_JWKS_CACHE_TTL_MS)

    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('refetches for an unknown kid (key rotation) and finds the new key', async () => {
    mockFetch
      .mockResolvedValueOnce(keysResponse([jwkOf()]))
      .mockResolvedValueOnce(
        keysResponse([jwkOf(), jwkOf(otherKey.publicKey, { kid: 'kid-rotated' })]),
      )

    await getOktaSigningKey(KEYS_URL, 'kid-current', T0)
    const rotated = await getOktaSigningKey(
      KEYS_URL,
      'kid-rotated',
      T0 + OKTA_JWKS_REFRESH_COOLDOWN_MS,
    )

    expect(rotated?.equals(otherKey.publicKey)).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('does not refetch for unknown kids within the cooldown', async () => {
    mockFetch.mockImplementation(async () => keysResponse())

    await getOktaSigningKey(KEYS_URL, 'kid-current', T0)
    const missing = await Promise.all([
      getOktaSigningKey(KEYS_URL, 'random-1', T0 + 1),
      getOktaSigningKey(KEYS_URL, 'random-2', T0 + OKTA_JWKS_REFRESH_COOLDOWN_MS - 1),
    ])

    expect(missing).toEqual([undefined, undefined])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(OKTA_JWKS_REFRESH_COOLDOWN_MS).toBe(30_000)
  })

  it('answers undefined after one refetch when the kid stays unknown', async () => {
    mockFetch.mockImplementation(async () => keysResponse())

    expect(await getOktaSigningKey(KEYS_URL, 'kid-unknown', T0)).toBeUndefined()

    // The first fetch is fresh (fetchedAt = T0), so no second fetch happens at T0.
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('shares one in-flight request between concurrent lookups', async () => {
    let release: (response: Response) => void = () => undefined
    mockFetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    )

    const lookups = Promise.all([
      getOktaSigningKey(KEYS_URL, 'kid-current', T0),
      getOktaSigningKey(KEYS_URL, 'kid-current', T0),
      getOktaSigningKey(KEYS_URL, 'kid-current', T0),
    ])
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
    release(keysResponse())
    const keys = await lookups

    expect(keys.every((key) => key?.equals(signingKey.publicKey))).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('caches per JWKS URL', async () => {
    mockFetch.mockImplementation(async () => keysResponse())
    const otherUrl = 'https://other.okta.com/oauth2/default/v1/keys'

    await getOktaSigningKey(KEYS_URL, 'kid-current', T0)
    await getOktaSigningKey(otherUrl, 'kid-current', T0)

    expect(mockFetch.mock.calls.map(([url]) => String(url))).toEqual([KEYS_URL, otherUrl])
  })

  it('forgets every key on clearOktaJwksCache()', async () => {
    mockFetch.mockImplementation(async () => keysResponse())

    await getOktaSigningKey(KEYS_URL, 'kid-current', T0)
    clearOktaJwksCache()
    await getOktaSigningKey(KEYS_URL, 'kid-current', T0)

    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['an EC key', { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }],
    ['an encryption key', { use: 'enc' }],
    ['an RS512 key', { alg: 'RS512' }],
    ['a key without kid', { kid: undefined }],
    ['a key without modulus', { n: undefined }],
    ['a malformed modulus', { n: '!!!' }],
  ])('skips %s', async (_label, overrides) => {
    mockFetch.mockImplementation(async () => keysResponse([jwkOf(signingKey.publicKey, overrides)]))

    expect(await getOktaSigningKey(KEYS_URL, 'kid-current', T0)).toBeUndefined()
  })

  it('skips an RSA key shorter than 2048 bits', async () => {
    const weak = generateKeyPairSync('rsa', { modulusLength: 1024 })
    mockFetch.mockImplementation(async () => keysResponse([jwkOf(weak.publicKey)]))

    expect(await getOktaSigningKey(KEYS_URL, 'kid-current', T0)).toBeUndefined()
  })

  it('accepts a key without use or alg, and imports only its public members', async () => {
    mockFetch.mockImplementation(async () =>
      keysResponse([jwkOf(signingKey.publicKey, { use: undefined, alg: undefined, x5c: ['x'] })]),
    )

    const key = await getOktaSigningKey(KEYS_URL, 'kid-current', T0)

    expect(key?.type).toBe('public')
    expect(key?.equals(signingKey.publicKey)).toBe(true)
  })

  it('keeps the first key when a kid repeats', async () => {
    mockFetch.mockImplementation(async () =>
      keysResponse([jwkOf(signingKey.publicKey), jwkOf(otherKey.publicKey)]),
    )

    const key = await getOktaSigningKey(KEYS_URL, 'kid-current', T0)

    expect(key?.equals(signingKey.publicKey)).toBe(true)
  })

  it.each([
    ['not an object', ['a']],
    ['no keys array', { keys: 'nope' }],
  ])('throws and reports an unreadable JWKS (%s)', async (_label, body) => {
    mockFetch.mockImplementation(async () => jsonResponse(200, body))

    const error = await failureOf(() => getOktaSigningKey(KEYS_URL, 'kid-current', T0))

    expect(error).toBeInstanceOf(OktaApiError)
    expect(error).toMatchObject({
      status: 200,
      code: 'invalid_response',
      message: 'Okta getJwks returned a JWKS without a keys array',
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'sso-okta',
      operation: 'getJwks',
      error: { name: 'OktaInvalidResponse' },
      detail: 'invalid_response',
    })
  })

  it('lets a later lookup retry after a failed fetch', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(503, { errorCode: 'E0000009' }))
      .mockResolvedValueOnce(keysResponse())

    await expect(getOktaSigningKey(KEYS_URL, 'kid-current', T0)).rejects.toBeInstanceOf(
      OktaApiError,
    )
    const key = await getOktaSigningKey(KEYS_URL, 'kid-current', T0 + 1)

    expect(key?.equals(signingKey.publicKey)).toBe(true)
  })
})
