/**
 * JWKS fetching, caching, and RS256 ID-token verification for the
 * Microsoft OAuth provider.
 *
 * Uses Node's built-in `crypto` module — no third-party JOSE library.
 * Validates signature, issuer, audience, and expiry as required by
 * OpenID Connect.
 *
 * @module
 */

import { createPublicKey, createVerify } from 'node:crypto'

import { trackBondFailure } from '@molecule/api-analytics'
import { get } from '@molecule/api-http'

import type { MicrosoftIdTokenClaims } from './types.js'

/**
 * RFC 7517 JSON Web Key (RS256 subset).
 */
export interface JsonWebKey {
  kty: string
  use?: string
  kid: string
  n: string
  e: string
  alg?: string
  x5c?: string[]
  issuer?: string
}

/**
 * Discovery response shape for the `/discovery/v2.0/keys` endpoint.
 */
export interface JwksResponse {
  keys: JsonWebKey[]
}

interface CacheEntry {
  expiresAt: number
  nextRotationCheck: number
  keys: JsonWebKey[]
  pending?: Promise<JsonWebKey[]>
}

/** A key request already reported at the JWKS endpoint. */
class SigningKeyRequestError extends Error {}

const ONE_HOUR_MS = 60 * 60 * 1000
const MAX_CACHED_TENANTS = 256
const ROTATION_COOLDOWN_MS = 30_000

const cache = new Map<string, CacheEntry>()

/**
 * Build the JWKS discovery URL for a given Microsoft tenant.
 * @param tenantId - Microsoft tenant identifier (e.g., `"common"`).
 * @returns The fully-qualified JWKS endpoint URL.
 */
export const jwksUrlFor = (tenantId: string): string =>
  `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/discovery/v2.0/keys`

/**
 * Fetch (and cache) the JWKS document for a Microsoft tenant.
 *
 * Cache TTL is one hour. Pass `force: true` (e.g., on a key-id miss)
 * to bypass the cache and refresh.
 *
 * @param tenantId - Microsoft tenant identifier.
 * @param options - Optional overrides.
 * @returns The list of JWKs from the tenant.
 */
export const getJwks = async (
  tenantId: string,
  options: { force?: boolean; refreshOnMiss?: boolean; now?: () => number } = {},
): Promise<JsonWebKey[]> => {
  const now = options.now ? options.now() : Date.now()
  const url = jwksUrlFor(tenantId)
  let entry = cache.get(url)
  if (!entry) {
    if (cache.size >= MAX_CACHED_TENANTS) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    entry = { expiresAt: 0, nextRotationCheck: 0, keys: [] }
    cache.set(url, entry)
  }
  if (entry.pending) return entry.pending
  if (
    !options.force &&
    now < entry.expiresAt &&
    (!options.refreshOnMiss || now < entry.nextRotationCheck)
  ) {
    return entry.keys
  }
  if (options.refreshOnMiss) entry.nextRotationCheck = now + ROTATION_COOLDOWN_MS
  entry.pending = fetchKeys(url)
  try {
    entry.keys = await entry.pending
    entry.expiresAt = now + ONE_HOUR_MS
    return entry.keys
  } finally {
    delete entry.pending
  }
}

/** Fetches the public keys for a single tenant and reports transport failures. */
async function fetchKeys(url: string): Promise<JsonWebKey[]> {
  try {
    const { data } = await get<JwksResponse>(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      timeout: 15_000,
    })
    if (!Array.isArray(data?.keys) || data.keys.length === 0) {
      trackBondFailure({
        bond: 'oauth-microsoft',
        operation: 'getJwks',
        error: new Error('Empty signing key response'),
      })
      return []
    }
    return data.keys
  } catch (_error) {
    // The transport error may contain request data. Only report the operation.
    const error = new SigningKeyRequestError('Signing key request failed')
    trackBondFailure({ bond: 'oauth-microsoft', operation: 'getJwks', error })
    throw error
  }
}

/**
 * Clear the in-memory JWKS cache (test-only / forced refresh).
 */
export const clearJwksCache = (): void => {
  cache.clear()
}

const base64UrlToBuffer = (input: string): Buffer => {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) throw new Error('Invalid JWT segment')
  return Buffer.from(input, 'base64url')
}

const decodeJoseSegment = (segment: string): Record<string, unknown> => {
  const json = base64UrlToBuffer(segment).toString('utf8')
  const parsed: unknown = JSON.parse(json)
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid JWT segment')
  }
  return parsed as Record<string, unknown>
}

/**
 * Verify an RS256 signature against the supplied JWK.
 * @param jwk - JSON Web Key with `kty: "RSA"` and `alg: "RS256"`.
 * @param signingInput - Concatenated `${header}.${payload}` string.
 * @param signature - Base64url-encoded signature segment.
 * @returns `true` if the signature verifies.
 */
export const verifyRs256Signature = (
  jwk: JsonWebKey,
  signingInput: string,
  signature: string,
): boolean => {
  if (
    jwk.kty !== 'RSA' ||
    (jwk.alg !== undefined && jwk.alg !== 'RS256') ||
    (jwk.use !== undefined && jwk.use !== 'sig')
  ) {
    return false
  }
  const publicKey = createPublicKey({
    key: { kty: jwk.kty, n: jwk.n, e: jwk.e },
    format: 'jwk',
  })
  const verifier = createVerify('RSA-SHA256')
  verifier.update(signingInput)
  verifier.end()
  return verifier.verify(publicKey, base64UrlToBuffer(signature))
}

/**
 * Microsoft's reserved *multi-tenant* / consumer authority segments. These
 * are the only configured `tenantId` values for which a token may legitimately
 * carry its own concrete tenant `tid` in the issuer (the multi-tenant contract
 * — any directory's users may sign in). A configured concrete tenant GUID is
 * the opposite: a single-tenant pin that must NOT be widened.
 */
const MULTI_TENANT_AUTHORITIES = new Set(['common', 'organizations', 'consumers'])
const PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad'
const TENANT_GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

/**
 * Acceptable issuer URLs for a given Microsoft tenant.
 *
 * The configured `tenantId` decides whether the token's own `tid` may
 * resolve the accepted issuer:
 *
 * - **Single-tenant pin** (a concrete tenant GUID): the issuer is fixed to
 *   that exact tenant. The token's `tid` is NEVER used to widen the accepted
 *   issuer set — Microsoft's public-cloud signing keys are shared across all
 *   tenants, so a validly-signed token from a *different* tenant would
 *   otherwise pass a single-tenant pin (a cross-tenant authentication
 *   bypass). The caller's separate `tid`-vs-config check (see
 *   `verifyMicrosoftIdToken`) is what enforces the tenant; this function does
 *   not silently trust an attacker-supplied `tid`.
 * - **Multi-tenant authority** (`common` / `organizations` / `consumers`):
 *   Microsoft's v2.0 issuer is the templated form
 *   `https://login.microsoftonline.com/{tid}/v2.0`, where `{tid}` is the
 *   signing tenant. Here accepting the token's `tid`-derived issuer IS the
 *   documented contract (the app intentionally allows any directory), so it
 *   is permitted.
 *
 * @param tenantId - The configured tenant id (`"common"` by default).
 * @param tokenTid - The `tid` claim from the token, when present.
 * @returns A list of acceptable `iss` values.
 */
export const allowedIssuers = (tenantId: string, tokenTid?: string): string[] => {
  const authority = tenantId.toLowerCase()
  let directory = tenantId
  if (MULTI_TENANT_AUTHORITIES.has(authority)) {
    if (!tokenTid || !TENANT_GUID.test(tokenTid)) return []
    const personal = tokenTid.toLowerCase() === PERSONAL_TENANT
    if ((authority === 'organizations' && personal) || (authority === 'consumers' && !personal))
      return []
    directory = tokenTid
  }
  return [
    `https://login.microsoftonline.com/${directory}/v2.0`,
    `https://sts.windows.net/${directory}/`,
  ]
}

/**
 * Verify a Microsoft-issued ID token end-to-end (signature, issuer,
 * audience, expiry).
 *
 * @param idToken - Compact JWS.
 * @param config - Tenant + audience config.
 * @param options - Optional clock + JWKS refresh hooks (test seams).
 * @returns Validated claims.
 */
export const verifyMicrosoftIdToken = async (
  idToken: string,
  config: { tenantId: string; audience: string },
  options: { now?: () => number; refreshOnMiss?: boolean } = {},
): Promise<MicrosoftIdTokenClaims> => {
  try {
    return await verifyClaims(idToken, config, options)
  } catch (error) {
    if (!(error instanceof SigningKeyRequestError)) {
      trackBondFailure({
        bond: 'oauth-microsoft',
        operation: 'verifyIdToken',
        error: new Error('ID token validation failed'),
      })
    }
    throw error
  }
}

/** Verifies the signature and checks claim validity against the configured authority. */
async function verifyClaims(
  idToken: string,
  config: { tenantId: string; audience: string },
  options: { now?: () => number; refreshOnMiss?: boolean },
): Promise<MicrosoftIdTokenClaims> {
  const now = options.now ? options.now() : Math.floor(Date.now() / 1000)
  const segments = idToken.split('.')
  if (segments.length !== 3) {
    throw new Error('Invalid ID token: expected three segments')
  }
  const [headerSeg, payloadSeg, signatureSeg] = segments
  if (!headerSeg || !payloadSeg) {
    throw new Error('Invalid ID token: empty segment')
  }

  const header = decodeJoseSegment(headerSeg)
  if (header.alg !== 'RS256') {
    throw new Error(`Unsupported alg: ${String(header.alg)}`)
  }
  if (!signatureSeg) {
    throw new Error('Invalid ID token: empty signature')
  }
  const kid = typeof header.kid === 'string' ? header.kid : undefined
  if (!kid) {
    throw new Error('Invalid ID token: missing kid')
  }

  const findKey = (keys: JsonWebKey[]): JsonWebKey | undefined => keys.find((k) => k.kid === kid)

  let keys = await getJwks(config.tenantId)
  let key = findKey(keys)
  if (!key && options.refreshOnMiss !== false) {
    keys = await getJwks(config.tenantId, { refreshOnMiss: true })
    key = findKey(keys)
  }
  if (!key) {
    throw new Error('Unknown signing key')
  }

  const signingInput = `${headerSeg}.${payloadSeg}`
  if (!verifyRs256Signature(key, signingInput, signatureSeg)) {
    throw new Error('ID token signature verification failed')
  }

  const payload = decodeJoseSegment(payloadSeg)
  const exp = typeof payload.exp === 'number' ? payload.exp : undefined
  const iat = typeof payload.iat === 'number' ? payload.iat : undefined
  const sub = typeof payload.sub === 'string' ? payload.sub : undefined
  const iss = typeof payload.iss === 'string' ? payload.iss : undefined
  const aud = typeof payload.aud === 'string' ? payload.aud : undefined
  const tid = typeof payload.tid === 'string' ? payload.tid : undefined

  if (
    !sub?.trim() ||
    !iss ||
    !aud ||
    exp === undefined ||
    iat === undefined ||
    !Number.isFinite(exp) ||
    !Number.isFinite(iat)
  ) {
    throw new Error('ID token missing required claims')
  }
  if (exp <= now) {
    throw new Error('ID token expired')
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || payload.nbf > now)
  ) {
    throw new Error('ID token not yet active or invalid nbf')
  }
  if (aud !== config.audience) {
    throw new Error('ID token audience mismatch')
  }
  if (!allowedIssuers(config.tenantId, tid).includes(iss)) {
    throw new Error('ID token issuer mismatch')
  }
  // Single-tenant pin: when a concrete tenant GUID is configured, the
  // token's own `tid` MUST equal it. Microsoft's public-cloud signing keys
  // are shared across every tenant, so a validly-signed token from another
  // directory must not satisfy a single-tenant configuration. Multi-tenant
  // authorities (`common` / `organizations` / `consumers`) intentionally
  // accept any directory's `tid` and are exempt from this gate.
  if (!MULTI_TENANT_AUTHORITIES.has(config.tenantId.toLowerCase()) && tid !== config.tenantId) {
    throw new Error('ID token tenant mismatch')
  }

  // Tenant-independent keys carry an issuer restricting which directory may use them.
  if (key.issuer !== undefined || MULTI_TENANT_AUTHORITIES.has(config.tenantId.toLowerCase())) {
    if (!tid || typeof key.issuer !== 'string' || key.issuer.replace('{tenantid}', tid) !== iss) {
      throw new Error('ID token signing key issuer mismatch')
    }
  }

  return {
    sub,
    iss,
    aud,
    exp,
    iat,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    preferred_username:
      typeof payload.preferred_username === 'string' ? payload.preferred_username : undefined,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    tid,
    oid: typeof payload.oid === 'string' ? payload.oid : undefined,
    claims: payload,
  }
}
