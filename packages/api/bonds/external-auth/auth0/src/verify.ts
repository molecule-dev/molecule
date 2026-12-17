/**
 * Auth0 token verification: RS256 signature against the tenant's signing
 * keys, then issuer, audience, expiry and not-before.
 *
 * @module
 */

import { type KeyObject, verify } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// "not configured" error below can name where to get the missing value.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { getSigningKey } from './jwks.js'
import { asString, isRecord, parseJson } from './request.js'
import { resolveSettings } from './state.js'
import type { Auth0TokenClaims } from './types.js'

/** The characters of a base64url segment (RFC 7515: no padding). */
const BASE64URL = /^[A-Za-z0-9_-]+$/

/**
 * The parts of a compact JWT this bond can verify.
 */
interface CompactJwt {
  /** The key id from the header. */
  kid: string
  /** `<header>.<payload>`: the bytes the signature covers. */
  signingInput: string
  /** The base64url payload segment. */
  payload: string
  /** The base64url signature segment. */
  signature: string
}

/**
 * Decodes one base64url JWT segment holding a JSON object.
 * @param segment - The base64url text.
 * @returns The object, or `undefined` when the segment is not a JSON object.
 */
const decodeSegment = (segment: string): Record<string, unknown> | undefined => {
  const parsed = parseJson(Buffer.from(segment, 'base64url').toString('utf8'))
  return isRecord(parsed) ? parsed : undefined
}

/**
 * Splits a compact JWT and checks its header: RS256 only (so a token cannot
 * choose `none` or a shared-secret algorithm), a key id, and no critical
 * extensions.
 * @param token - The compact JWT.
 * @returns The parts, or `undefined` when this is not an RS256 JWT with a key id.
 */
const parseToken = (token: string): CompactJwt | undefined => {
  const segments = token.split('.')
  if (segments.length !== 3 || !segments.every((segment) => BASE64URL.test(segment))) {
    return undefined
  }
  const [header, payload, signature] = segments
  const decoded = decodeSegment(header)
  if (!decoded) return undefined
  const { alg, kid, crit } = decoded
  if (alg !== 'RS256' || typeof kid !== 'string' || !kid || crit !== undefined) return undefined
  return { kid, signingInput: `${header}.${payload}`, payload, signature }
}

/**
 * Checks a token's RS256 signature.
 * @param key - The public key the token names.
 * @param jwt - The token's parts.
 * @returns `true` when the signature is valid.
 */
const isSignedBy = (key: KeyObject, jwt: CompactJwt): boolean => {
  try {
    return verify(
      'RSA-SHA256',
      Buffer.from(jwt.signingInput, 'ascii'),
      key,
      Buffer.from(jwt.signature, 'base64url'),
    )
  } catch (_error) {
    // Intentional: a signature node cannot check is an invalid signature, and
    // an invalid token is a normal outcome (null), not a failure to report.
    return false
  }
}

/**
 * Reads a finite number claim.
 * @param value - The claim's value.
 * @returns The number, or `undefined` for any other value.
 */
const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/**
 * Checks a verified payload's claims and narrows them.
 * @param payload - The payload of a token whose signature is valid.
 * @param issuer - The issuer the token must name.
 * @param audience - The audience the token must be issued for, when one is required.
 * @returns The claims, or `null` when a required claim is missing or does not match.
 */
const readClaims = (
  payload: Record<string, unknown>,
  issuer: string,
  audience: string | undefined,
): Auth0TokenClaims | null => {
  const now = Date.now() / 1000
  const sub = asString(payload.sub)
  const exp = asNumber(payload.exp)
  // An absent not-before never blocks; one that is not a number always does.
  const nbf = payload.nbf === undefined ? -Infinity : (asNumber(payload.nbf) ?? Infinity)
  const aud = (Array.isArray(payload.aud) ? payload.aud : [payload.aud]).filter(
    (item): item is string => typeof item === 'string',
  )

  if (payload.iss !== issuer || !sub?.trim()) return null
  if (audience && !aud.includes(audience)) return null
  if (exp === undefined || exp <= now || nbf > now) return null

  return {
    iss: issuer,
    sub,
    aud,
    exp,
    iat: asNumber(payload.iat),
    azp: asString(payload.azp),
    scope: asString(payload.scope),
    permissions: Array.isArray(payload.permissions)
      ? payload.permissions.filter((item): item is string => typeof item === 'string')
      : undefined,
    email: asString(payload.email),
    email_verified:
      typeof payload.email_verified === 'boolean' ? payload.email_verified : undefined,
    claims: payload,
  }
}

/**
 * Verifies a token issued by the configured Auth0 tenant and returns its
 * claims, or `null` when the token is empty, malformed, expired, not yet
 * valid, signed with anything but a current tenant RS256 key, or issued by
 * another issuer or for another audience. A leading `Bearer ` is ignored, so
 * the raw `Authorization` header value works too.
 *
 * Accepts user tokens AND machine tokens (client-credentials grant) — use
 * `provider.verifyUserToken()` when only a logged-in user may pass. Use this
 * function when a route needs `permissions`, `scope` or custom claims.
 *
 * @param token - The token the frontend sends (an access token for your API, or an ID token).
 * @returns The verified claims, or `null` if the token cannot be verified.
 * @throws {Error} When `AUTH0_DOMAIN` is not configured (tagged 503 `config.notConfigured`).
 * @throws {Auth0ApiError} When the signing keys must be fetched and Auth0 answers with an error.
 */
export const verifyAuth0Token = async (token: string): Promise<Auth0TokenClaims | null> => {
  const compact = typeof token === 'string' ? token.replace(/^Bearer\s+/i, '').trim() : ''
  if (!compact) return null

  const { domain, audience, baseUrl } = resolveSettings()
  if (!domain || !baseUrl) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured',
    // instead of every user silently reading as logged out.
    throw configNotConfiguredError('AUTH0_DOMAIN', 'Auth0 token verification')
  }

  const jwt = parseToken(compact)
  if (!jwt) return null
  const key = await getSigningKey(`${baseUrl}/.well-known/jwks.json`, jwt.kid)
  if (!key || !isSignedBy(key, jwt)) return null
  const payload = decodeSegment(jwt.payload)
  return payload ? readClaims(payload, `https://${domain}/`, audience) : null
}
