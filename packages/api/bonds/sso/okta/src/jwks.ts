/**
 * Okta JWKS fetcher and cache: the authorization server's RS256 signing keys
 * (`GET /oauth2/<authServerId>/v1/keys`), imported as `node:crypto` public
 * keys.
 *
 * @module
 */

import { createPublicKey, type KeyObject } from 'node:crypto'

import { invalidResponse, isRecord, oktaRequest, stringOf } from './client.js'

/** How long fetched keys are trusted before they are fetched again, in milliseconds (1 hour). */
export const OKTA_JWKS_CACHE_TTL_MS = 60 * 60 * 1000

/**
 * The shortest time between two fetches caused by an unknown `kid` (a key
 * rotation), in milliseconds: tokens with random `kid`s cannot turn into a
 * stream of requests to Okta.
 */
export const OKTA_JWKS_REFRESH_COOLDOWN_MS = 30_000

/** The smallest RSA modulus accepted, in bits. */
const MIN_RSA_MODULUS_BITS = 2048

/** Fetched keys of one JWKS URL. */
interface JwksEntry {
  /** When the keys were fetched, in milliseconds since the epoch. */
  fetchedAt: number
  /** The usable RS256 signing keys by `kid`. */
  keys: Map<string, KeyObject>
}

/** Fetched keys by JWKS URL (the URL changes with `OKTA_DOMAIN` / `OKTA_AUTH_SERVER_ID`). */
const cache = new Map<string, JwksEntry>()

/** In-flight fetches by JWKS URL: concurrent sign-ins share one request. */
const pending = new Map<string, Promise<JwksEntry>>()

/**
 * Forgets every fetched key, so the next verification fetches the JWKS
 * again. For tests and after changing the Okta configuration at runtime.
 */
export const clearOktaJwksCache = (): void => {
  cache.clear()
  pending.clear()
}

/**
 * Imports one JWK when it is a usable RS256 signing key: `kty: 'RSA'`, a
 * `kid`, `use` absent or `'sig'`, `alg` absent or `'RS256'`, and a modulus of
 * at least 2048 bits.
 * @param jwk - One entry of the JWKS `keys` array.
 * @returns The `kid` and the public key, or `undefined` to skip the entry.
 */
const importSigningKey = (jwk: unknown): { kid: string; key: KeyObject } | undefined => {
  if (!isRecord(jwk)) return undefined
  const kid = stringOf(jwk, 'kid')
  const n = stringOf(jwk, 'n')
  const e = stringOf(jwk, 'e')
  if (!kid || !n || !e || jwk.kty !== 'RSA') return undefined
  if (jwk.use !== undefined && jwk.use !== 'sig') return undefined
  if (jwk.alg !== undefined && jwk.alg !== 'RS256') return undefined

  let key: KeyObject
  try {
    // Only the public RSA members are imported: nothing else in the entry
    // (private members, `x5c`, extra fields) can change the key.
    key = createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' })
  } catch (_error) {
    // Intentional: one malformed key must not disable the others; a token
    // signed with it fails verification as an unknown `kid`.
    return undefined
  }
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0
  return bits >= MIN_RSA_MODULUS_BITS ? { kid, key } : undefined
}

/**
 * Downloads the JWKS and caches its usable keys.
 * @param keysUrl - The JWKS URL.
 * @param now - The current time in milliseconds since the epoch.
 * @returns The new cache entry.
 * @throws {OktaApiError} When Okta cannot be reached, answers non-2xx, or
 *   returns a body without a `keys` array.
 */
async function fetchKeys(keysUrl: string, now: number): Promise<JwksEntry> {
  const { status, body } = await oktaRequest({ operation: 'getJwks', method: 'GET', url: keysUrl })
  if (!isRecord(body) || !Array.isArray(body.keys)) {
    throw invalidResponse('getJwks', status, body, 'a JWKS without a keys array')
  }
  const keys = new Map<string, KeyObject>()
  for (const raw of body.keys) {
    const imported = importSigningKey(raw)
    // The first key with a `kid` wins: a later duplicate cannot replace it.
    if (imported && !keys.has(imported.kid)) keys.set(imported.kid, imported.key)
  }
  const entry: JwksEntry = { fetchedAt: now, keys }
  cache.set(keysUrl, entry)
  return entry
}

/**
 * Fetches the JWKS, sharing an in-flight request for the same URL.
 * @param keysUrl - The JWKS URL.
 * @param now - The current time in milliseconds since the epoch.
 * @returns The fresh cache entry.
 */
const refresh = (keysUrl: string, now: number): Promise<JwksEntry> => {
  const inFlight = pending.get(keysUrl)
  if (inFlight) return inFlight
  const request = fetchKeys(keysUrl, now).finally(() => {
    pending.delete(keysUrl)
  })
  pending.set(keysUrl, request)
  return request
}

/**
 * Returns the RS256 public key with the given `kid` from the authorization
 * server's JWKS. Keys are cached for {@link OKTA_JWKS_CACHE_TTL_MS}; an
 * unknown `kid` (Okta rotated its keys) fetches the JWKS again at most once
 * per {@link OKTA_JWKS_REFRESH_COOLDOWN_MS}.
 *
 * @param keysUrl - The JWKS URL (`resolveOktaConfig().keysUrl`).
 * @param kid - The `kid` from the ID token's header.
 * @param now - The current time in milliseconds since the epoch.
 * @returns The public key, or `undefined` when the JWKS has no usable key with that `kid`.
 * @throws {OktaApiError} When the JWKS cannot be fetched or read.
 */
export async function getOktaSigningKey(
  keysUrl: string,
  kid: string,
  now: number = Date.now(),
): Promise<KeyObject | undefined> {
  let entry = cache.get(keysUrl)
  if (!entry || now - entry.fetchedAt >= OKTA_JWKS_CACHE_TTL_MS) entry = await refresh(keysUrl, now)
  const key = entry.keys.get(kid)
  if (key || now - entry.fetchedAt < OKTA_JWKS_REFRESH_COOLDOWN_MS) return key
  return (await refresh(keysUrl, now)).keys.get(kid)
}
