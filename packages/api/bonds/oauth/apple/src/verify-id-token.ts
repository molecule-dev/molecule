/**
 * Verifies an Apple-issued ID token's RS256 signature, issuer, audience,
 * and expiration. Surfaces the decoded payload as {@link AppleIdTokenClaims}.
 *
 * @module
 */

import jwt, { type JwtHeader } from 'jsonwebtoken'

import { trackBondFailure } from '@molecule/api-analytics'

import { SigningKeyRequestError } from './error.js'
import { getAppleJwks, jwkToPem } from './jwks.js'
import type { AppleIdTokenClaims } from './types.js'

/** The expected `iss` claim for Apple-issued ID tokens. */
export const APPLE_ID_TOKEN_ISSUER = `https://appleid.apple.com` as const

const decodeHeader = (idToken: string): JwtHeader => {
  const decoded = jwt.decode(idToken, { complete: true })

  if (!decoded || typeof decoded === `string` || !decoded.header) {
    throw new Error(`Invalid Apple ID token: unable to decode header.`)
  }

  return decoded.header
}

/**
 * Verifies an Apple ID token. Fetches Apple's JWKS, locates the key
 * matching the token's `kid`, verifies the RS256 signature, then asserts
 * `iss === 'https://appleid.apple.com'`, `aud === OAUTH_APPLE_CLIENT_ID`,
 * and that the token has not expired.
 *
 * @param idToken - The compact-serialized JWT to verify.
 * @returns The decoded and validated {@link AppleIdTokenClaims}.
 */
export const verifyIdToken = async (idToken: string): Promise<AppleIdTokenClaims> => {
  try {
    return await verifyClaims(idToken)
  } catch (error) {
    if (!(error instanceof SigningKeyRequestError)) {
      trackBondFailure({
        bond: 'oauth-apple',
        operation: 'verifyIdToken',
        error: new Error('ID token validation failed'),
      })
    }
    throw error
  }
}

/** Verifies the token signature and the required Apple identity claims. */
async function verifyClaims(idToken: string): Promise<AppleIdTokenClaims> {
  if (!idToken) {
    throw new Error(`verifyIdToken requires a non-empty idToken.`)
  }

  const audience = process.env.OAUTH_APPLE_CLIENT_ID

  if (!audience) {
    throw new Error(`OAUTH_APPLE_CLIENT_ID is not configured.`)
  }

  const header = decodeHeader(idToken)

  if (typeof header.kid !== 'string' || !header.kid) {
    throw new Error(`Invalid Apple ID token: missing 'kid' header.`)
  }

  if (header.alg !== `RS256`) {
    throw new Error(`Invalid Apple ID token: unexpected alg '${header.alg}'.`)
  }

  let keys = await getAppleJwks()
  let jwk = keys.get(header.kid)

  if (!jwk) {
    // Key rotation: the cached JWKS (TTL 1h) may predate the key that signed
    // this token. Force ONE refetch before failing — otherwise every login
    // fails with "unknown kid" until the cache expires (the microsoft bond
    // handles rotation the same way via its refresh-on-miss).
    keys = await getAppleJwks(true)
    jwk = keys.get(header.kid)
  }

  if (!jwk) {
    throw new Error('Apple JWKS does not contain a key for kid in the token.')
  }

  if (
    jwk.kty !== 'RSA' ||
    (jwk.alg !== undefined && jwk.alg !== 'RS256') ||
    (jwk.use !== undefined && jwk.use !== 'sig')
  ) {
    throw new Error('Invalid Apple signing key')
  }
  const pem = jwkToPem(jwk)

  const payload = jwt.verify(idToken, pem, {
    algorithms: [`RS256`],
    audience,
    issuer: APPLE_ID_TOKEN_ISSUER,
  })

  if (
    typeof payload === `string` ||
    !payload ||
    typeof payload.sub !== 'string' ||
    !payload.sub.trim()
  ) {
    throw new Error(`Invalid Apple ID token: payload missing 'sub'.`)
  }

  if (!Number.isFinite(payload.exp) || !Number.isFinite(payload.iat)) {
    throw new Error('Invalid Apple ID token: missing expiration or issuance time')
  }
  return payload as AppleIdTokenClaims
}
