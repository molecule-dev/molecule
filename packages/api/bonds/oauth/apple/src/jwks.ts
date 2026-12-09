/**
 * JWKS fetcher and cache for Apple's public verification keys.
 *
 * Apple publishes its ID-token signing keys at
 * `https://appleid.apple.com/auth/keys`. We fetch them lazily, cache the
 * result for one hour, and convert each JWK to a PEM-encoded SPKI public
 * key for use with `jsonwebtoken.verify`.
 *
 * @module
 */

import { createPublicKey } from 'node:crypto'

import { trackBondFailure } from '@molecule/api-analytics'
import { get } from '@molecule/api-http'

import { SigningKeyRequestError } from './error.js'

/** A single public-key entry as returned by Apple's JWKS endpoint. */
export interface AppleJwk {
  kty: string
  kid: string
  use?: string
  alg?: string
  n: string
  e: string
}

/** Apple JWKS endpoint URL. */
export const APPLE_JWKS_URL = `https://appleid.apple.com/auth/keys` as const

/** TTL for the cached JWKS, in milliseconds (1 hour). */
export const JWKS_CACHE_TTL_MS = 60 * 60 * 1000

interface CachedJwks {
  expiresAt: number
  keysByKid: Map<string, AppleJwk>
}

let cache: CachedJwks | null = null
let pending: Promise<Map<string, AppleJwk>> | undefined
let nextRotationCheck = 0
const ROTATION_COOLDOWN_MS = 30_000

/**
 * Reset the JWKS cache. Exposed for tests; production code should not call this.
 */
export const resetJwksCache = (): void => {
  cache = null
  nextRotationCheck = 0
}

/**
 * Fetch Apple's JWKS, returning a `kid` → JWK map. Cached for {@link JWKS_CACHE_TTL_MS}.
 *
 * @returns A map of `kid` to JWK suitable for verifying Apple ID tokens.
 */
export const getAppleJwks = async (refreshOnMiss = false): Promise<Map<string, AppleJwk>> => {
  const now = Date.now()
  if (pending) return pending
  if (cache && cache.expiresAt > now && (!refreshOnMiss || now < nextRotationCheck)) {
    return cache.keysByKid
  }
  if (refreshOnMiss) nextRotationCheck = now + ROTATION_COOLDOWN_MS
  pending = fetchKeys(now)
    .catch((_error: unknown) => {
      // The transport error may contain request data. All waiters share this safe failure.
      const error = new SigningKeyRequestError('Signing key request failed')
      trackBondFailure({ bond: 'oauth-apple', operation: 'getJwks', error })
      throw error
    })
    .finally(() => {
      pending = undefined
    })
  return pending
}

/** Downloads the current signing keys and refreshes the cached expiry time. */
async function fetchKeys(now: number): Promise<Map<string, AppleJwk>> {
  const { data } = await get<{ keys: AppleJwk[] }>(APPLE_JWKS_URL, {
    headers: { accept: `application/json` },
    redirect: 'error',
    timeout: 15_000,
  })

  const keysByKid = new Map<string, AppleJwk>()

  if (!Array.isArray(data?.keys) || data.keys.length === 0) {
    trackBondFailure({
      bond: 'oauth-apple',
      operation: 'getJwks',
      error: new Error('Signing key response has no keys'),
    })
  }
  for (const key of data?.keys ?? []) {
    if (key.kid) {
      keysByKid.set(key.kid, key)
    }
  }

  cache = {
    expiresAt: now + JWKS_CACHE_TTL_MS,
    keysByKid,
  }

  return keysByKid
}

/**
 * Convert a JWK to a PEM-encoded SPKI public key string suitable for
 * passing to `jsonwebtoken.verify` with algorithm `RS256`.
 *
 * @param jwk - The JWK to convert.
 * @returns A PEM-encoded SPKI public key.
 */
export const jwkToPem = (jwk: AppleJwk): string => {
  const keyObject = createPublicKey({
    key: { ...jwk },
    format: `jwk`,
  })

  return keyObject.export({ format: `pem`, type: `spki` }) as string
}
