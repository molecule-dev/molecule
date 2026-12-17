/**
 * Firebase Auth HTTP client — thin `fetch` wrappers around Google's public
 * signing-key endpoint and Identity Toolkit's `accounts:lookup`.
 *
 * @see https://firebase.google.com/docs/reference/rest/auth#section-get-account-info
 *
 * @module
 */

import { createPublicKey, type KeyObject } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { resolveSettings, type SigningKeyCache, state } from './state.js'
import { type FirebaseAccount, FirebaseAuthApiError, type FirebaseErrorBody } from './types.js'

/** Identity Toolkit's REST base URL. Override with `FIREBASE_AUTH_BASE_URL`. */
export const FIREBASE_AUTH_DEFAULT_BASE_URL = 'https://identitytoolkit.googleapis.com'

/**
 * Google's JWK Set of the public keys that sign Firebase ID tokens. Override
 * with `FIREBASE_JWKS_URL`.
 */
export const FIREBASE_DEFAULT_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'

/** How long one request to Google may take before it is aborted. */
const REQUEST_TIMEOUT_MS = 10_000

/** Key lifetime when the response carries no `Cache-Control: max-age`. */
const DEFAULT_KEY_TTL_MS = 60 * 60 * 1000

/** The shortest key lifetime honored, so `max-age=0` cannot cause a fetch per token. */
const MIN_KEY_TTL_MS = 60 * 1000

/** The longest key lifetime honored, so a retired key cannot linger for days. */
const MAX_KEY_TTL_MS = 24 * 60 * 60 * 1000

/**
 * How long after a fetch an unknown key id may trigger another one. Google
 * publishes a key well before it signs with it, so an unknown `kid` is almost
 * always a forged token; the cooldown keeps such tokens from causing a fetch each.
 */
const UNKNOWN_KID_REFETCH_COOLDOWN_MS = 30 * 1000

/**
 * The Identity Toolkit codes that mean "this token or its account is no longer
 * good" — a normal runtime condition, reported as `null`, never as an error.
 */
const REJECTED_TOKEN_CODES = new Set([
  'INVALID_ID_TOKEN',
  'TOKEN_EXPIRED',
  'USER_DISABLED',
  'USER_NOT_FOUND',
])

/**
 * The smallest RSA modulus a signing key may have, in bits (Google's keys are
 * 2048). `createPublicKey` reads a JWK with an empty or short modulus without
 * complaint, and a short key can be factored, so anything smaller is not trusted.
 */
const MIN_RSA_MODULUS_BITS = 2048

/** Hosts a plain `http://` endpoint override may name. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** What a request to Google returned, read once. */
interface JsonResponse {
  status: number
  ok: boolean
  cacheControl: string | null
  text: string
  parsed: unknown
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to Google's `{ error: { code, message, status } }` shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a Google error.
 */
const toErrorBody = (parsed: unknown): FirebaseErrorBody | undefined => {
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined
  const { code, message, status, details } = parsed.error
  const reasons = Array.isArray(details)
    ? details.map((detail: unknown) => (isRecord(detail) ? detail.reason : undefined))
    : []
  return {
    code: typeof code === 'number' ? code : undefined,
    message: typeof message === 'string' ? message : undefined,
    status: typeof status === 'string' ? status : undefined,
    reason: reasons.find((reason): reason is string => typeof reason === 'string'),
  }
}

/**
 * Describes a failed response that carried no Google error body.
 *
 * @param text - The raw response text.
 * @returns A short excerpt of the body.
 */
const excerptOf = (text: string): string => text.trim().slice(0, 200) || 'no response body'

/**
 * Checks an endpoint URL before anything is sent to it. Signing keys decide
 * which tokens are trusted, and a lookup carries the user's ID token, so both
 * endpoints must be `https://`; plain `http://` is accepted for localhost only.
 *
 * @param value - The endpoint URL.
 * @param envKey - The environment variable that overrides it, named in the error.
 * @returns The URL, unchanged.
 * @throws {Error} When the URL is not an `https://` (or localhost `http://`) URL.
 */
const checkedEndpoint = (value: string, envKey: string): string => {
  const url = URL.canParse(value) ? new URL(value) : undefined
  const secure =
    url?.protocol === 'https:' || (url?.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
  if (!secure) {
    throw new Error(
      `${envKey} must be an https:// URL (http:// is accepted for localhost only). ` +
        'Fix the value, or unset it to use the Google endpoint.',
    )
  }
  return value
}

/**
 * Sends one request to Google and reads the response. Redirects are refused
 * (key material and ID tokens go only to the configured host) and the request
 * is aborted after {@link REQUEST_TIMEOUT_MS}.
 *
 * @param url - The absolute URL.
 * @param init - Method, headers and body.
 * @returns The status, `Cache-Control` header and body.
 */
const request = async (url: string, init: RequestInit): Promise<JsonResponse> => {
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const text = await response.text()
  return {
    status: response.status,
    ok: response.ok,
    cacheControl: response.headers.get('cache-control'),
    text,
    parsed: parseJson(text),
  }
}

/**
 * Emits `bond.failure` for a failed call to Google. The class name carries the
 * HTTP status and the detail carries Google's error code; neither carries
 * request content.
 *
 * @param operation - Which call failed.
 * @param error - The thrown value.
 */
const trackFailure = (operation: 'jwks' | 'lookup', error: unknown): void => {
  const apiError = error instanceof FirebaseAuthApiError ? error : undefined
  trackBondFailure({
    bond: 'external-auth-firebase',
    operation,
    error: { name: apiError ? `FirebaseAuthHttp${apiError.status}` : 'FirebaseAuthError' },
    detail: apiError?.code,
  })
}

/**
 * How long a fetched key set stays fresh, from its `Cache-Control` header.
 *
 * @param cacheControl - The header's value, or `null` when absent.
 * @returns The lifetime in milliseconds, within the honored bounds.
 */
const keyTtlMs = (cacheControl: string | null): number => {
  const maxAge = /\bmax-age=(\d+)/i.exec(cacheControl ?? '')?.[1]
  if (maxAge === undefined) return DEFAULT_KEY_TTL_MS
  return Math.min(Math.max(Number(maxAge) * 1000, MIN_KEY_TTL_MS), MAX_KEY_TTL_MS)
}

/**
 * Adds one RSA public key to a key set; anything OpenSSL cannot read as an
 * RSA public key of at least {@link MIN_RSA_MODULUS_BITS} bits is left out.
 *
 * @param keys - The key set being built.
 * @param kid - The key id.
 * @param input - The key as a JWK, or as a PEM X.509 certificate.
 */
const addKey = (
  keys: Map<string, KeyObject>,
  kid: string,
  input: Parameters<typeof createPublicKey>[0],
): void => {
  try {
    const key = createPublicKey(input)
    const modulusBits = key.asymmetricKeyDetails?.modulusLength ?? 0
    if (key.asymmetricKeyType === 'rsa' && modulusBits >= MIN_RSA_MODULUS_BITS) {
      keys.set(kid, key)
    }
  } catch (_error) {
    // Intentional: one unreadable entry must not discard the usable keys beside
    // it. A response with no usable key at all is reported by the caller.
  }
}

/**
 * Reads the public keys out of either format Google serves them in: a JWK Set
 * (`{ keys: [{ kid, kty, n, e }] }`) or a map of key id to PEM X.509
 * certificate.
 *
 * @param parsed - The parsed response body.
 * @returns The RSA signing keys by key id; empty when the body held none.
 */
const toSigningKeys = (parsed: unknown): Map<string, KeyObject> => {
  const keys = new Map<string, KeyObject>()
  if (!isRecord(parsed)) return keys
  if (Array.isArray(parsed.keys)) {
    for (const jwk of parsed.keys as unknown[]) {
      if (!isRecord(jwk)) continue
      const { kid, kty, n, e, use, alg } = jwk
      if (kty !== 'RSA' || typeof kid !== 'string' || !kid) continue
      if (typeof n !== 'string' || typeof e !== 'string') continue
      if ((use !== undefined && use !== 'sig') || (alg !== undefined && alg !== 'RS256')) continue
      addKey(keys, kid, { key: { kty, n, e }, format: 'jwk' })
    }
    return keys
  }
  for (const [kid, certificate] of Object.entries(parsed)) {
    if (typeof certificate === 'string' && certificate.includes('BEGIN CERTIFICATE')) {
      addKey(keys, kid, certificate)
    }
  }
  return keys
}

/**
 * Fetches Google's current signing keys and stores them in the cache.
 *
 * @param url - The key endpoint.
 * @returns The fetched key set.
 * @throws {FirebaseAuthApiError} When the endpoint answers non-2xx or without a usable key.
 */
const fetchSigningKeys = async (url: string): Promise<SigningKeyCache> => {
  try {
    const response = await request(url, { method: 'GET', headers: { Accept: 'application/json' } })
    if (!response.ok) {
      throw new FirebaseAuthApiError(
        'jwks',
        response.status,
        toErrorBody(response.parsed),
        excerptOf(response.text),
      )
    }
    const keys = toSigningKeys(response.parsed)
    if (keys.size === 0) {
      throw new FirebaseAuthApiError(
        'jwks',
        response.status,
        undefined,
        'the response held no usable RSA signing keys',
      )
    }
    const now = Date.now()
    const cache: SigningKeyCache = {
      url,
      keys,
      fetchedAtMs: now,
      expiresAtMs: now + keyTtlMs(response.cacheControl),
    }
    state.keyCache = cache
    return cache
  } catch (error) {
    trackFailure('jwks', error)
    throw error
  }
}

/**
 * Fetches the signing keys, sharing one request between every caller that
 * needs the same URL while it is in flight.
 *
 * @param url - The key endpoint.
 * @returns The fetched key set.
 */
const loadSigningKeys = async (url: string): Promise<SigningKeyCache> => {
  if (state.keyRequest?.url === url) return state.keyRequest.promise
  const promise = fetchSigningKeys(url)
  state.keyRequest = { url, promise }
  try {
    return await promise
  } finally {
    if (state.keyRequest?.promise === promise) state.keyRequest = null
  }
}

/**
 * Returns the Google public key that signs Firebase ID tokens under a key id,
 * or `null` when Google publishes no such key.
 *
 * Keys are fetched from `FIREBASE_JWKS_URL` (default
 * {@link FIREBASE_DEFAULT_JWKS_URL}) and cached for the response's
 * `Cache-Control: max-age` (held between 1 minute and 24 hours; 1 hour when
 * the header is absent). A key id missing from a fresh cache triggers one
 * refetch, at most every 30 seconds, so a key rotation is picked up without a
 * fetch per forged token.
 *
 * @param kid - The key id from the token's header.
 * @returns The RSA public key, or `null` for an unknown key id.
 * @throws {FirebaseAuthApiError} When the key endpoint answers non-2xx or without a usable key.
 */
export const getFirebaseSigningKey = async (kid: string): Promise<KeyObject | null> => {
  const url = checkedEndpoint(
    resolveSettings().jwksUrl ?? FIREBASE_DEFAULT_JWKS_URL,
    'FIREBASE_JWKS_URL',
  )
  const now = Date.now()
  const cached = state.keyCache
  const fresh = cached !== null && cached.url === url && now < cached.expiresAtMs
  const mayHaveRotated =
    fresh && !cached.keys.has(kid) && now - cached.fetchedAtMs >= UNKNOWN_KID_REFETCH_COOLDOWN_MS
  const cache = fresh && !mayHaveRotated ? cached : await loadSigningKeys(url)
  return cache.keys.get(kid) ?? null
}

/**
 * Narrows an `accounts:lookup` response to the account it describes.
 *
 * @param parsed - The parsed response body.
 * @returns The account, or `null` when the response named no account.
 */
const toAccount = (parsed: unknown): FirebaseAccount | null => {
  const user: unknown =
    isRecord(parsed) && Array.isArray(parsed.users) ? parsed.users[0] : undefined
  if (!isRecord(user) || typeof user.localId !== 'string' || !user.localId) return null
  const validSince = typeof user.validSince === 'string' ? Number(user.validSince) : Number.NaN
  return {
    userId: user.localId,
    email: typeof user.email === 'string' ? user.email : undefined,
    emailVerified: user.emailVerified === true,
    disabled: user.disabled === true,
    tokensValidAfter: Number.isFinite(validSince) ? validSince : undefined,
  }
}

/**
 * Whether the Identity Toolkit lookup is available: `FIREBASE_WEB_API_KEY` is
 * set (or `webApiKey` was passed to `configureFirebase()`). When it is,
 * `provider.verifyUserToken()` runs the lookup for every token; check this
 * before calling `lookupFirebaseAccount()` yourself.
 *
 * @returns `true` when a Web API key is configured.
 */
export const hasAccountLookup = (): boolean => Boolean(resolveSettings().webApiKey)

/**
 * Asks Identity Toolkit (`POST /v1/accounts:lookup`) for the account an ID
 * token belongs to. Google validates the token itself, so this also catches
 * what a signature check cannot: an account that was disabled or deleted, or
 * a token revoked after it was issued.
 *
 * @param idToken - The raw Firebase ID token.
 * @returns The account, or `null` when Google rejects the token (invalid, expired,
 *   revoked) or its account (disabled, deleted).
 * @throws {Error} When `FIREBASE_WEB_API_KEY` is not set (guard with `hasAccountLookup()`).
 * @throws {FirebaseAuthApiError} When Identity Toolkit fails for any other reason
 *   (an invalid or restricted API key, a quota, an outage).
 */
export const lookupFirebaseAccount = async (idToken: string): Promise<FirebaseAccount | null> => {
  const { webApiKey, baseUrl } = resolveSettings()
  if (!webApiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Google 403 from an unauthenticated request.
    throw configNotConfiguredError('FIREBASE_WEB_API_KEY', 'Firebase account lookup')
  }
  const base = checkedEndpoint(
    baseUrl ?? FIREBASE_AUTH_DEFAULT_BASE_URL,
    'FIREBASE_AUTH_BASE_URL',
  ).replace(/\/+$/, '')
  try {
    const response = await request(`${base}/v1/accounts:lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': webApiKey },
      body: JSON.stringify({ idToken }),
    })
    if (response.ok) return toAccount(response.parsed)
    const error = new FirebaseAuthApiError(
      'lookup',
      response.status,
      toErrorBody(response.parsed),
      excerptOf(response.text),
    )
    if (response.status === 400 && error.code && REJECTED_TOKEN_CODES.has(error.code)) return null
    throw error
  } catch (error) {
    trackFailure('lookup', error)
    throw error
  }
}

/**
 * Test hook: clears the cached signing keys AND any settings set via
 * `configureFirebase()`, returning the module to its pristine state. The next
 * verification re-reads the environment and fetches the keys again.
 */
export const resetFirebase = (): void => {
  state.settings = {}
  state.keyCache = null
  state.keyRequest = null
  state.warnedProjectMismatch = false
}
