/**
 * INTERNAL signing-key lookup — deliberately NOT re-exported from the package
 * barrel. Fetches the tenant's JSON Web Key Set, keeps the usable RS256 public
 * keys for `AUTH0_JWKS_CACHE_TTL_MS`, and fetches again when a token names a
 * key id the cache does not have (key rotation), at most once per
 * `AUTH0_JWKS_REFETCH_COOLDOWN_MS`.
 */
import { createPublicKey, type KeyObject } from 'node:crypto'

import { isRecord, reportFailure, sendRequest } from './request.js'
import { type JwksCache, refresh, state } from './state.js'
import {
  AUTH0_JWKS_CACHE_TTL_MS,
  AUTH0_JWKS_REFETCH_COOLDOWN_MS,
  Auth0ApiError,
} from './transport.js'

/** The smallest RSA modulus accepted for RS256 (RFC 7518 section 3.3), in bits. */
const MIN_RSA_MODULUS_BITS = 2048

/**
 * Turns one JWKS entry into a public key, when it is an RSA signing key this
 * bond can use for RS256.
 * @param entry - One item of the JWKS `keys` array.
 * @returns The key id and public key, or `undefined` for any other entry.
 */
const toSigningKey = (entry: unknown): { kid: string; key: KeyObject } | undefined => {
  if (!isRecord(entry)) return undefined
  const { kid, kty, n, e, use, alg } = entry
  if (typeof kid !== 'string' || !kid || kty !== 'RSA') return undefined
  if (typeof n !== 'string' || typeof e !== 'string') return undefined
  if ((use !== undefined && use !== 'sig') || (alg !== undefined && alg !== 'RS256')) {
    return undefined
  }
  try {
    const key = createPublicKey({ key: { kty, n, e }, format: 'jwk' })
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0
    return bits >= MIN_RSA_MODULUS_BITS ? { kid, key } : undefined
  } catch (_error) {
    // Intentional: a JWKS entry node cannot read as an RSA key is skipped like
    // any other unusable entry — a set with no usable key at all is reported
    // by the caller.
    return undefined
  }
}

/**
 * Fetches the key set at a URL.
 * @param url - The JWKS URL.
 * @returns The fetched set, stamped with its fetch and expiry times.
 * @throws {Auth0ApiError} When Auth0 answers with an error, or with no usable signing key.
 */
const fetchJwks = (url: string): Promise<JwksCache> =>
  reportFailure('getJwks', async () => {
    const { status, body } = await sendRequest(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    })
    const keys = new Map<string, KeyObject>()
    for (const entry of isRecord(body) && Array.isArray(body.keys) ? body.keys : []) {
      const signingKey = toSigningKey(entry)
      if (signingKey) keys.set(signingKey.kid, signingKey.key)
    }
    if (keys.size === 0) {
      throw new Auth0ApiError({
        status,
        code: 'invalid_response',
        message: 'the signing-key response (JWKS) has no usable RS256 key',
      })
    }
    const fetchedAt = Date.now()
    return { key: url, keys, fetchedAt, expiresAt: fetchedAt + AUTH0_JWKS_CACHE_TTL_MS }
  })

/**
 * Finds the public key a token was signed with.
 *
 * @param url - The tenant's JWKS URL.
 * @param kid - The key id from the token's header.
 * @returns The public key, or `undefined` when the tenant publishes no such key.
 * @throws {Auth0ApiError} When the key set has to be fetched and Auth0 answers with an error.
 */
export const getSigningKey = async (url: string, kid: string): Promise<KeyObject | undefined> => {
  const now = Date.now()
  const cached = state.jwks.value?.key === url ? state.jwks.value : null
  // The cache answers while it is fresh and either has the key or was fetched
  // too recently for the key to have been rotated in since.
  const answers =
    cached !== null &&
    now < cached.expiresAt &&
    (cached.keys.has(kid) || now - cached.fetchedAt < AUTH0_JWKS_REFETCH_COOLDOWN_MS)
  const jwks =
    cached !== null && answers ? cached : await refresh(state.jwks, url, () => fetchJwks(url))
  return jwks.keys.get(kid)
}
