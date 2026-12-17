/**
 * INTERNAL JWKS handling for the Clerk integration — where the signing keys
 * come from, fetching them, and caching them with a refetch on an unknown
 * `kid` (key rotation). Deliberately NOT re-exported from the package barrel
 * (`src/index.ts`).
 *
 * Uses Node's built-in `node:crypto` — no third-party JOSE library.
 *
 * @module
 */

import { createPublicKey, type KeyObject } from 'node:crypto'

import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { CLERK_JWKS_CACHE_TTL_MS, CLERK_JWKS_REFRESH_COOLDOWN_MS } from './constants.js'
import { ClerkApiError } from './errors.js'
import {
  invalidSettingError,
  isUnder,
  type JwksCacheEntry,
  requireSecureUrl,
  type ResolvedClerkSettings,
  state,
  trimTrailingSlashes,
} from './state.js'
import { asArray, asString, isRecord, sendJson, tracked } from './transport.js'

/** What a missing setting disables, as the "not configured" error words it. */
const CAPABILITY = 'Clerk session verification'

/** The path every Clerk Frontend API serves its JWKS at. */
const WELL_KNOWN_JWKS_PATH = '/.well-known/jwks.json'

/** The smallest RSA key accepted as a signing key, in bits. Clerk signs with 2048 or 3072-bit keys. */
const MIN_RSA_MODULUS_BITS = 2048

/**
 * Where one verification gets its signing keys, and what the keys vouch for.
 */
export interface JwksSource {
  /**
   * The JWKS URL.
   */
  url: string

  /**
   * The secret key to authenticate the fetch with. Set only when the URL is on the Backend API:
   * the secret key is never sent anywhere else.
   */
  bearer?: string

  /**
   * The `iss` a token must carry, without a trailing slash. `undefined` when the issuer cannot be
   * known (secret key only), in which case `iss` is not matched.
   */
  issuer: string | undefined
}

/**
 * Reads the Frontend API host out of a publishable key: `pk_test_` or `pk_live_` followed by the
 * base64 of `<host>$`.
 * @param publishableKey - The publishable key.
 * @returns The host (e.g. `clerk.example.com`), or `undefined` when the key is not a publishable key.
 */
const frontendApiHost = (publishableKey: string): string | undefined => {
  const encoded = /^pk_(?:test|live)_([A-Za-z0-9+/=]+)$/.exec(publishableKey)?.[1]
  if (!encoded) return undefined
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  if (!decoded.endsWith('$')) return undefined
  const host = decoded.slice(0, -1)
  return /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(host) ? host : undefined
}

/**
 * Decides where the signing keys come from, in this order: the explicit JWKS URL, the Frontend
 * API the publishable key names (public, no secret needed), then the Backend API's `/jwks` with
 * the secret key.
 *
 * @param settings - The effective settings.
 * @returns The JWKS source.
 * @throws {Error} A 503 `config.notConfigured` error when no source is configured, or when the publishable key or JWKS URL is set to a value that cannot be used.
 */
export const resolveJwksSource = (settings: ResolvedClerkSettings): JwksSource => {
  const host = settings.publishableKey ? frontendApiHost(settings.publishableKey) : undefined
  if (settings.publishableKey && !host) {
    throw invalidSettingError(
      'CLERK_PUBLISHABLE_KEY',
      'is not a Clerk publishable key (expected pk_test_... or pk_live_..., copied from Clerk Dashboard → API keys)',
      CAPABILITY,
    )
  }
  // Clerk issues tokens as the Frontend API the publishable key names, also
  // when that API is reached through a proxy, so the key is the best source
  // of the expected issuer; an explicit `issuer` setting overrides it.
  const expected = settings.issuer ?? (host ? `https://${host}` : undefined)

  if (settings.jwksUrl) {
    const url = requireSecureUrl('CLERK_JWKS_URL', settings.jwksUrl, CAPABILITY)
    const onBackendApi = isUnder(url, settings.baseUrl)
    if (onBackendApi && !settings.secretKey) {
      // The Backend API's JWKS endpoint needs the secret key; without it the
      // fetch is an opaque 401, so name the key instead.
      throw configNotConfiguredError('CLERK_SECRET_KEY', `${CAPABILITY} through the Backend API`)
    }
    // With no publishable key to name the issuer, a Frontend API JWKS URL
    // does: it sits directly under the Frontend API URL.
    const underFrontendApi = url.pathname.endsWith(WELL_KNOWN_JWKS_PATH)
      ? trimTrailingSlashes(`${url.origin}${url.pathname.slice(0, -WELL_KNOWN_JWKS_PATH.length)}`)
      : undefined
    return {
      url: url.href,
      bearer: onBackendApi ? settings.secretKey : undefined,
      issuer: expected ?? underFrontendApi,
    }
  }

  if (host) {
    return { url: `https://${host}${WELL_KNOWN_JWKS_PATH}`, issuer: expected }
  }

  if (settings.secretKey) {
    requireSecureUrl('CLERK_BASE_URL', settings.baseUrl, CAPABILITY)
    return { url: `${settings.baseUrl}/jwks`, bearer: settings.secretKey, issuer: expected }
  }

  throw configNotConfiguredError('CLERK_PUBLISHABLE_KEY', CAPABILITY)
}

/**
 * Turns a JWKS document into verification keys, keeping only what can verify an RS256 session
 * token: RSA keys of at least 2048 bits with a `kid`, meant for signatures. Anything else in the
 * set (encryption keys, other key types, a weak or malformed entry) is skipped.
 * @param data - The parsed JWKS response.
 * @returns The usable keys by `kid`, or `undefined` when the response is not a JWKS document.
 */
const toSigningKeys = (data: unknown): Map<string, KeyObject> | undefined => {
  const entries = isRecord(data) ? asArray(data.keys) : undefined
  if (!entries) return undefined
  const keys = new Map<string, KeyObject>()
  for (const entry of entries) {
    if (!isRecord(entry) || entry.kty !== 'RSA') continue
    const kid = asString(entry.kid)
    const n = asString(entry.n)
    const e = asString(entry.e)
    if (!kid || !n || !e) continue
    if (entry.use !== undefined && entry.use !== 'sig') continue
    if (entry.alg !== undefined && entry.alg !== 'RS256') continue
    let key: KeyObject
    try {
      key = createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' })
    } catch (_error) {
      // Intentional: an entry node:crypto cannot read as an RSA public key is
      // skipped like any other unusable entry; a set with no usable key at all
      // is reported by the caller.
      continue
    }
    // node:crypto reads a truncated or garbled modulus as a (tiny) key rather
    // than refusing it, so the size is what tells a real signing key apart.
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_MODULUS_BITS) continue
    keys.set(kid, key)
  }
  return keys
}

/**
 * Fetches the signing keys from a JWKS source, reporting a failure to telemetry.
 * @param source - The JWKS source.
 * @returns The usable keys by `kid`.
 * @throws {ClerkApiError} When the JWKS endpoint answers with a non-2xx status, or with a body that holds no usable RS256 key.
 */
const fetchSigningKeys = (source: JwksSource): Promise<Map<string, KeyObject>> =>
  tracked('getJwks', async () => {
    const response = await sendJson({ method: 'GET', url: source.url, bearer: source.bearer })
    const keys = toSigningKeys(response.data)
    if (!keys || keys.size === 0) {
      throw new ClerkApiError(
        response.status,
        undefined,
        'the JWKS response holds no usable RS256 signing key',
      )
    }
    return keys
  })

/**
 * Refetches a JWKS, sharing one request between every verification that asks while it is in
 * flight.
 * @param entry - The cache entry to refresh.
 * @param source - The JWKS source.
 * @param now - The current time, in milliseconds since the Unix epoch.
 * @returns The fetched keys by `kid`.
 */
const refresh = (
  entry: JwksCacheEntry,
  source: JwksSource,
  now: number,
): Promise<Map<string, KeyObject>> => {
  entry.pending ??= (async (): Promise<Map<string, KeyObject>> => {
    entry.nextRefreshAt = now + CLERK_JWKS_REFRESH_COOLDOWN_MS
    try {
      const keys = await fetchSigningKeys(source)
      entry.keys = keys
      entry.expiresAt = now + CLERK_JWKS_CACHE_TTL_MS
      return keys
    } finally {
      entry.pending = undefined
    }
  })()
  return entry.pending
}

/**
 * Finds the public key a token names by `kid`. The JWKS is fetched when the cache is empty or
 * older than its TTL, and once more when the `kid` is unknown (Clerk rotated its signing key),
 * at most once per cooldown.
 *
 * @param source - The JWKS source.
 * @param kid - The `kid` from the token's header.
 * @param now - The current time, in milliseconds since the Unix epoch.
 * @returns The key, or `undefined` when the instance has no such key.
 * @throws {ClerkApiError} When the JWKS has to be fetched and the endpoint answers with a non-2xx status or an unusable body.
 */
export const getSigningKey = async (
  source: JwksSource,
  kid: string,
  now: number,
): Promise<KeyObject | undefined> => {
  let entry = state.jwks.get(source.url)
  if (!entry) {
    entry = { keys: new Map(), expiresAt: 0, nextRefreshAt: 0 }
    state.jwks.set(source.url, entry)
  }
  const cached = entry.keys.get(kid)
  if (now < entry.expiresAt && (cached || now < entry.nextRefreshAt)) return cached
  const keys = await refresh(entry, source, now)
  return keys.get(kid)
}
