/**
 * Clerk session token verification: an RS256 signature check against the
 * instance's JWKS with Node's built-in `node:crypto`, then the claim checks
 * Clerk documents for manual verification.
 *
 * @see https://clerk.com/docs/guides/sessions/manual-jwt-verification
 *
 * @module
 */

import { type KeyObject, verify } from 'node:crypto'

import './secrets.js'

import { getSigningKey, type JwksSource, resolveJwksSource } from './jwks.js'
import { type ResolvedClerkSettings, resolveSettings, trimTrailingSlashes } from './state.js'
import { asString, isRecord, tracked } from './transport.js'
import type { ClerkSession } from './types.js'

/** A JWT segment: unpadded base64url, never empty. */
const SEGMENT = /^[A-Za-z0-9_-]+$/

/** Every Clerk user id starts with this; a machine token's subject (`mch_...`) does not. */
const USER_ID_PREFIX = 'user_'

/**
 * The parts of a compact JWT that verification reads.
 */
interface DecodedToken {
  /**
   * The `kid` from the header: which signing key signed the token.
   */
  kid: string

  /**
   * The claims. Not to be trusted before the signature is checked.
   */
  claims: Record<string, unknown>

  /**
   * The bytes the signature covers: `<header>.<payload>` as they appear in the token.
   */
  signingInput: Buffer

  /**
   * The signature.
   */
  signature: Buffer
}

/**
 * Decodes one base64url JWT segment to a JSON object.
 * @param segment - The segment.
 * @returns The object, or `undefined` when the segment does not hold a JSON object.
 */
const decodeSegment = (segment: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return isRecord(parsed) ? parsed : undefined
  } catch (_error) {
    // Intentional: a segment that is not JSON makes the token malformed, and a
    // malformed token is an unverified one (null), not an error to report.
    return undefined
  }
}

/**
 * Splits a compact JWT and checks its header is one Clerk signs session tokens with: `alg`
 * `RS256` (never `none` or a symmetric algorithm), a `kid`, and `typ` `JWT` when present (an
 * OAuth access token says `at+jwt`).
 * @param token - The raw token.
 * @returns The decoded token, or `undefined` when it is not a well-formed Clerk session JWT.
 */
const decodeToken = (token: string): DecodedToken | undefined => {
  const segments = token.split('.')
  if (segments.length !== 3 || !segments.every((segment) => SEGMENT.test(segment))) {
    return undefined
  }
  const [headerSegment, payloadSegment, signatureSegment] = segments
  const header = decodeSegment(headerSegment)
  const claims = decodeSegment(payloadSegment)
  if (!header || !claims) return undefined
  if (header.alg !== 'RS256') return undefined
  if (header.typ !== undefined && header.typ !== 'JWT') return undefined
  const kid = asString(header.kid)
  if (!kid) return undefined
  return {
    kid,
    claims,
    signingInput: Buffer.from(`${headerSegment}.${payloadSegment}`),
    signature: Buffer.from(signatureSegment, 'base64url'),
  }
}

/**
 * Whether a claim is a usable NumericDate (seconds since the Unix epoch).
 * @param value - The claim.
 * @returns `true` for a finite number.
 */
const isNumericDate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/**
 * Checks the claims of a token whose signature already verified, and maps them to a session.
 * @param claims - The token's claims.
 * @param settings - The effective settings.
 * @param source - The JWKS source the signing key came from, which knows the expected issuer.
 * @param now - The current time, in milliseconds since the Unix epoch.
 * @returns The session, or `null` when a claim rules the token out.
 */
const toSession = (
  claims: Record<string, unknown>,
  settings: ResolvedClerkSettings,
  source: JwksSource,
  now: number,
): ClerkSession | null => {
  const skew = settings.clockSkewSeconds * 1000

  const userId = asString(claims.sub)
  if (!userId || !userId.startsWith(USER_ID_PREFIX) || userId.length === USER_ID_PREFIX.length) {
    return null
  }

  const { exp, nbf, iat } = claims
  if (!isNumericDate(exp) || exp * 1000 <= now - skew) return null
  if (nbf !== undefined && (!isNumericDate(nbf) || nbf * 1000 > now + skew)) return null
  if (iat !== undefined && (!isNumericDate(iat) || iat * 1000 > now + skew)) return null

  const issuer = asString(claims.iss)
  if (!issuer) return null
  if (source.issuer !== undefined && trimTrailingSlashes(issuer) !== source.issuer) return null

  if (claims.azp !== undefined && typeof claims.azp !== 'string') return null
  const authorizedParty = asString(claims.azp)
  if (
    settings.authorizedParties.length > 0 &&
    (!authorizedParty || !settings.authorizedParties.includes(authorizedParty))
  ) {
    // Once origins are configured, a token without `azp` is rejected too:
    // accepting it would let any token skip the check by omitting the claim.
    return null
  }

  if (claims.sts === 'pending' && !settings.acceptPendingSessions) return null

  const email = asString(claims.email)
  const organization = isRecord(claims.o) ? asString(claims.o.id) : undefined
  return {
    userId,
    sessionId: asString(claims.sid),
    email: email?.includes('@') ? email : undefined,
    organizationId: organization ?? asString(claims.org_id),
    issuer,
    authorizedParty,
    expiresAt: exp,
    claims,
  }
}

/**
 * Whether a public key verifies a token's RS256 signature.
 * @param key - The public key the token's `kid` names.
 * @param token - The decoded token.
 * @returns `true` when the signature is the key's.
 */
const isSignedBy = (key: KeyObject, token: DecodedToken): boolean =>
  verify('RSA-SHA256', token.signingInput, key, token.signature)

/**
 * Verifies a Clerk session token and returns what it says, or `null` when it cannot be trusted.
 *
 * The token must be an RS256 JWT signed by one of the instance's keys (fetched from its JWKS and
 * cached), not expired (`exp`), already valid (`nbf`, `iat`), issued by the instance (`iss`), for
 * a Clerk user (`sub` starts with `user_`), minted for an allowed origin (`azp`, when
 * `authorizedParties` is configured) and not `pending` (`sts`). Use this instead of
 * `provider.verifyUserToken()` when a route needs the session id, the active Organization or a
 * custom claim. It never calls the Backend API, so `email` is only the token's own `email`
 * claim.
 *
 * @param token - The raw session token: the `Authorization: Bearer` value, or the `__session` cookie.
 * @returns The verified session, or `null` for an empty, malformed, forged, expired or otherwise unacceptable token. A bad token never throws.
 * @throws {Error} A 503 `config.notConfigured` error when no publishable key, JWKS URL or secret key is configured.
 * @throws {ClerkApiError} When the JWKS has to be fetched and Clerk answers with an error. A network failure rejects with the `fetch` error.
 */
export const verifySessionToken = async (token: string): Promise<ClerkSession | null> => {
  if (typeof token !== 'string' || token.length === 0) return null

  // Settings are resolved before the token is looked at, so a bond that is
  // not configured says so on the first call rather than answering "invalid
  // token" (a 401) for every user.
  const settings = resolveSettings()
  const source = await tracked('verifyToken', async () => resolveJwksSource(settings))

  const decoded = decodeToken(token)
  if (!decoded) return null

  const now = Date.now()
  const key = await getSigningKey(source, decoded.kid, now)
  if (!key || !isSignedBy(key, decoded)) return null

  return toSession(decoded.claims, settings, source, now)
}
