/**
 * PKCE (RFC 7636, S256) and `nonce` helpers for the Okta sign-in.
 *
 * @module
 */

import { createHash, randomBytes } from 'node:crypto'

import type { OktaPkcePair } from './types.js'

/** A PKCE code verifier: 43–128 unreserved characters (RFC 7636 §4.1). */
const CODE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/

/** An S256 code challenge: the base64url of a SHA-256 digest (43 characters). */
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/

/**
 * Whether a value is a valid PKCE code verifier (43–128 characters of
 * `A-Z a-z 0-9 - . _ ~`).
 * @param value - The candidate verifier.
 * @returns `true` when it is valid.
 */
export const isCodeVerifier = (value: unknown): value is string =>
  typeof value === 'string' && CODE_VERIFIER.test(value)

/**
 * Whether a value has the shape of an S256 code challenge (43 base64url
 * characters).
 * @param value - The candidate challenge.
 * @returns `true` when it has that shape.
 */
export const isCodeChallenge = (value: unknown): value is string =>
  typeof value === 'string' && CODE_CHALLENGE.test(value)

/**
 * Computes the S256 code challenge of a verifier: `BASE64URL(SHA-256(verifier))`.
 * @param codeVerifier - The verifier.
 * @returns The code challenge.
 * @throws {TypeError} When `codeVerifier` is not 43–128 characters of `A-Z a-z 0-9 - . _ ~`.
 */
export const createCodeChallenge = (codeVerifier: string): string => {
  if (!isCodeVerifier(codeVerifier)) {
    throw new TypeError(
      'A PKCE code verifier must be 43-128 characters of A-Z a-z 0-9 - . _ ~ (RFC 7636); ' +
        'use createPkcePair() to make one.',
    )
  }
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')
}

/**
 * Makes a fresh PKCE pair: a 256-bit random verifier and its S256 challenge.
 * Store `codeVerifier` server-side (next to `state`), send `codeChallenge` to
 * `getAuthorizationUrl()`, and pass `codeVerifier` to `exchangeCode()`.
 * @returns The verifier and its challenge.
 */
export const createPkcePair = (): OktaPkcePair => {
  const codeVerifier = randomBytes(32).toString('base64url')
  return { codeVerifier, codeChallenge: createCodeChallenge(codeVerifier) }
}

/**
 * Makes a fresh 256-bit random `nonce` (base64url). Store it server-side
 * (next to `state`), send it to `getAuthorizationUrl()`, and pass it to
 * `exchangeCode()`.
 * @returns The nonce.
 */
export const createNonce = (): string => randomBytes(32).toString('base64url')
