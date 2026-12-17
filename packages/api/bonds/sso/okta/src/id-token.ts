/**
 * Okta ID-token verification with `node:crypto`: a strict RS256 signature
 * check against the authorization server's JWKS, then the OIDC claim checks
 * (`iss`, `aud`, `azp`, `exp`, `nbf`, `iat`, `sub`, `nonce`, `at_hash`).
 *
 * @module
 */

import { constants, createHash, timingSafeEqual, verify } from 'node:crypto'

import {
  failure,
  isRecord,
  OktaApiError,
  requireClientId,
  resolveOktaConfig,
  stringOf,
} from './client.js'
import { getOktaSigningKey } from './jwks.js'
import type { OktaIdTokenClaims, VerifyIdTokenOptions } from './types.js'

/** How far the clocks of Okta and this server may disagree, in seconds. */
export const OKTA_CLOCK_SKEW_SECONDS = 60

/** One non-empty base64url segment of a compact JWS. */
const BASE64URL = /^[A-Za-z0-9_-]+$/

/** Why an ID token was rejected (reported to bond telemetry as the failure detail). */
export type OktaIdTokenRejection =
  | 'malformed'
  | 'alg'
  | 'crit'
  | 'kid'
  | 'signature'
  | 'iss'
  | 'aud'
  | 'azp'
  | 'exp'
  | 'nbf'
  | 'iat'
  | 'sub'
  | 'nonce'
  | 'at_hash'

/**
 * Builds (and reports) the error for a rejected ID token. The token itself is
 * never put in the error or the report.
 * @param reason - The failed check.
 * @param message - What is wrong, for the error message.
 * @returns The error to throw.
 */
const rejected = (reason: OktaIdTokenRejection, message: string): OktaApiError =>
  failure(
    'verifyIdToken',
    'OktaInvalidIdToken',
    new OktaApiError(`Okta ID token rejected (${reason}): ${message}`, {
      code: 'invalid_id_token',
    }),
    reason,
  )

/**
 * Decodes one base64url segment holding a JSON object.
 * @param segment - The encoded header or payload.
 * @returns The object, or `undefined` when the segment is not a JSON object.
 */
const decodeJson = (segment: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return isRecord(value) ? value : undefined
  } catch (_error) {
    // Intentional: the caller reports a segment that is not JSON as a malformed token.
    return undefined
  }
}

/**
 * Compares two strings in constant time (over their SHA-256 digests, so
 * lengths do not leak either).
 * @param a - One string.
 * @param b - The other string.
 * @returns `true` when they are equal.
 */
const safeEqual = (a: string, b: string): boolean =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())

/**
 * Shows an untrusted claim value in an error message, shortened.
 * @param value - The claim value.
 * @returns A short description.
 */
const shown = (value: unknown): string =>
  typeof value === 'string'
    ? JSON.stringify(value.slice(0, 100))
    : value === undefined
      ? 'missing'
      : `a ${typeof value}`

/**
 * Whether a value is a finite number (a NumericDate claim).
 * @param value - The claim value.
 * @returns `true` for a finite number.
 */
const isNumericDate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/**
 * Computes the OIDC `at_hash` of an access token for RS256: the base64url of
 * the left half of its SHA-256 digest.
 * @param accessToken - The access token.
 * @returns The expected `at_hash`.
 */
export const accessTokenHash = (accessToken: string): string =>
  createHash('sha256').update(accessToken, 'ascii').digest().subarray(0, 16).toString('base64url')

/**
 * Verifies an ID token issued by the configured Okta authorization server
 * and returns its claims.
 *
 * Checks, in order: the compact-JWS shape; `alg` is exactly `RS256` (so
 * `none`, `HS256` and every other algorithm are refused before any key is
 * looked up); no `crit` header; a `kid` whose RSA key (2048 bits or more) is
 * in the JWKS; the RSASSA-PKCS1-v1_5 SHA-256 signature; `iss` equals
 * `https://<OKTA_DOMAIN>/oauth2/<OKTA_AUTH_SERVER_ID>`; `aud` contains
 * `OKTA_CLIENT_ID` (and `azp`, when present or when there are several
 * audiences, equals it); `exp` has not passed and `iat` / `nbf` are not in
 * the future, each with {@link OKTA_CLOCK_SKEW_SECONDS} of tolerance; `sub` is
 * set; `nonce` equals `options.nonce`; `at_hash` matches
 * `options.accessToken` when both are present.
 *
 * @param idToken - The compact-serialized ID token from Okta's token endpoint.
 * @param options - The expected `nonce`, the access token and the current time.
 * @returns The verified claims.
 * @throws {TypeError} When `options.nonce` is blank, or the token carries a
 *   `nonce` but `options.nonce` is not set (the caller forgot to pass it).
 * @throws {Error} A tagged config-missing error (503) when `OKTA_DOMAIN` or
 *   `OKTA_CLIENT_ID` is not set, or a configuration error for a malformed one.
 * @throws {OktaApiError} With `code: 'invalid_id_token'` when a check fails,
 *   or the JWKS fetch's error when the keys cannot be read.
 */
export async function verifyIdToken(
  idToken: string,
  options: VerifyIdTokenOptions = {},
): Promise<OktaIdTokenClaims> {
  if (options.nonce !== undefined && options.nonce.trim() === '') {
    throw new TypeError(
      'verifyIdToken() got a blank `nonce`: pass the nonce the sign-in was started with, or leave it out.',
    )
  }
  const clientId = requireClientId()
  const { issuer, keysUrl } = resolveOktaConfig()
  const nowMs = options.now ?? Date.now()
  const now = Math.floor(nowMs / 1000)

  const parts = typeof idToken === 'string' ? idToken.split('.') : []
  if (parts.length !== 3) throw rejected('malformed', 'it is not a compact JWS of three parts')
  const [encodedHeader, encodedPayload, encodedSignature] = parts
  const header = BASE64URL.test(encodedHeader) ? decodeJson(encodedHeader) : undefined
  const payload = BASE64URL.test(encodedPayload) ? decodeJson(encodedPayload) : undefined
  if (!header || !payload) {
    throw rejected('malformed', 'its header or payload is not a base64url-encoded JSON object')
  }

  // The algorithm allow-list runs BEFORE any key is looked up: `none` (no
  // signature) and `HS256` (the public key misused as an HMAC secret) never
  // reach the signature check.
  if (header.alg !== 'RS256') {
    throw rejected('alg', `its alg is ${shown(header.alg)}; only RS256 is accepted`)
  }
  if ('crit' in header) throw rejected('crit', 'it has a crit header the bond does not support')
  const kid = stringOf(header, 'kid')
  if (!kid) throw rejected('kid', 'its header has no kid')
  if (!BASE64URL.test(encodedSignature)) throw rejected('signature', 'it has no signature')

  const key = await getOktaSigningKey(keysUrl, kid, nowMs)
  if (!key) {
    throw rejected(
      'kid',
      `no RS256 signing key of ${keysUrl} has its kid; check OKTA_DOMAIN and OKTA_AUTH_SERVER_ID`,
    )
  }
  let valid: boolean
  try {
    valid = verify(
      'sha256',
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      { key, padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(encodedSignature, 'base64url'),
    )
  } catch (_error) {
    // Intentional: a signature the key cannot check is an invalid signature,
    // reported just below.
    valid = false
  }
  if (!valid) throw rejected('signature', 'its RS256 signature does not verify')

  if (payload.iss !== issuer) {
    throw rejected(
      'iss',
      `its iss is ${shown(payload.iss)}, not ${issuer}; OKTA_DOMAIN and OKTA_AUTH_SERVER_ID ` +
        'must name the authorization server that issued it',
    )
  }

  const aud = payload.aud
  const audiences =
    typeof aud === 'string'
      ? [aud]
      : Array.isArray(aud) && aud.every((entry): entry is string => typeof entry === 'string')
        ? aud
        : undefined
  if (!audiences || !audiences.includes(clientId)) {
    throw rejected('aud', 'its aud does not contain OKTA_CLIENT_ID')
  }
  if (payload.azp !== undefined && payload.azp !== clientId) {
    throw rejected('azp', 'its azp is not OKTA_CLIENT_ID')
  }
  if (new Set(audiences).size > 1 && payload.azp === undefined) {
    throw rejected('azp', 'it has several audiences but no azp')
  }

  const { exp, iat, nbf } = payload
  if (!isNumericDate(exp)) throw rejected('exp', 'it has no numeric exp')
  if (now - OKTA_CLOCK_SKEW_SECONDS >= exp) throw rejected('exp', 'it has expired')
  if (!isNumericDate(iat)) throw rejected('iat', 'it has no numeric iat')
  if (iat > now + OKTA_CLOCK_SKEW_SECONDS) throw rejected('iat', 'it was issued in the future')
  if (nbf !== undefined && (!isNumericDate(nbf) || nbf > now + OKTA_CLOCK_SKEW_SECONDS)) {
    throw rejected('nbf', 'it is not valid yet')
  }

  const sub = typeof payload.sub === 'string' && payload.sub.trim() !== '' ? payload.sub : undefined
  if (!sub) throw rejected('sub', 'it has no sub')
  if (payload.idp !== undefined && typeof payload.idp !== 'string') {
    throw rejected('malformed', 'its idp claim is not a string')
  }

  const tokenNonce = payload.nonce
  if (options.nonce === undefined) {
    if (tokenNonce !== undefined) {
      throw new TypeError(
        'The Okta ID token carries a nonce, so this sign-in was started with one: pass the ' +
          'nonce you stored to exchangeCode({ code, redirectUri, nonce }).',
      )
    }
  } else if (typeof tokenNonce !== 'string' || !safeEqual(tokenNonce, options.nonce)) {
    throw rejected('nonce', 'its nonce does not match the one the sign-in was started with')
  }

  const atHash = payload.at_hash
  if (atHash !== undefined && options.accessToken !== undefined) {
    if (typeof atHash !== 'string' || !safeEqual(atHash, accessTokenHash(options.accessToken))) {
      throw rejected('at_hash', 'its at_hash does not match the access token')
    }
  }

  return { ...payload, iss: issuer, sub, aud: typeof aud === 'string' ? aud : audiences, exp, iat }
}
