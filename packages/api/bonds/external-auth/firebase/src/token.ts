/**
 * INTERNAL Firebase ID token parsing and checks — deliberately NOT re-exported
 * from the package barrel. Pure functions: no network, no environment.
 *
 * @see https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library
 */
import { type KeyObject, verify } from 'node:crypto'

import type { FirebaseIdTokenClaims } from './types.js'

/**
 * The issuer prefix of every Firebase ID token; the project ID follows it.
 */
export const FIREBASE_ISSUER_PREFIX = 'https://securetoken.google.com/'

/**
 * How far in the future `iat` and `auth_time` may lie, in seconds. Google
 * mints the token, so a server whose clock runs slightly behind sees a fresh
 * token as issued "in the future". Expiry (`exp`) gets no such allowance.
 */
export const CLOCK_SKEW_SECONDS = 60

/**
 * The longest Firebase UID.
 */
const MAX_SUBJECT_LENGTH = 128

/**
 * One base64url segment of a compact JWT (unpadded, URL-safe alphabet only).
 */
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/

/**
 * A structurally valid RS256 JWT, split into the parts verification needs.
 * Nothing in it is trusted until the signature and claims are checked.
 */
export interface DecodedIdToken {
  /**
   * The id of the Google key that signed the token (header `kid`).
   */
  kid: string

  /**
   * The unverified payload.
   */
  payload: Record<string, unknown>

  /**
   * The signed bytes: `<header>.<payload>` as sent.
   */
  signedData: Buffer

  /**
   * The decoded signature.
   */
  signature: Buffer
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
 * Decodes one base64url JWT segment that must hold a JSON object.
 *
 * @param segment - The base64url text.
 * @returns The object, or `null` when the segment is not a JSON object.
 */
const parseSegment = (segment: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return isRecord(parsed) ? parsed : null
  } catch (_error) {
    // Intentional: a segment that is not JSON makes the token malformed, which
    // the caller reports as an unverified token (null). Nothing to log.
    return null
  }
}

/**
 * Splits a compact JWT and checks its header. Firebase signs ID tokens with
 * RS256 only, so any other `alg` (including `none`, which the Auth emulator
 * uses) is refused here, before a key is ever looked up.
 *
 * @param token - The raw ID token.
 * @returns The decoded parts, or `null` when the token is not an RS256 JWT with a key id.
 */
export const decodeIdToken = (token: string): DecodedIdToken | null => {
  const segments = token.split('.')
  if (segments.length !== 3 || !segments.every((segment) => BASE64URL_SEGMENT.test(segment))) {
    return null
  }
  const [headerSegment, payloadSegment, signatureSegment] = segments
  const header = parseSegment(headerSegment)
  const payload = parseSegment(payloadSegment)
  if (!header || !payload) return null
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length === 0) {
    return null
  }
  return {
    kid: header.kid,
    payload,
    signedData: Buffer.from(`${headerSegment}.${payloadSegment}`, 'utf8'),
    signature: Buffer.from(signatureSegment, 'base64url'),
  }
}

/**
 * Checks the token's RS256 signature against one of Google's public keys.
 *
 * @param decoded - The decoded token.
 * @param key - The public key named by the token's `kid`.
 * @returns `true` when the key signed exactly these bytes.
 */
export const hasValidSignature = (decoded: DecodedIdToken, key: KeyObject): boolean => {
  try {
    return verify('RSA-SHA256', decoded.signedData, key, decoded.signature)
  } catch (_error) {
    // Intentional: a key or signature OpenSSL refuses to process cannot have
    // produced a valid signature, so the token is unverified.
    return false
  }
}

/**
 * Whether a claim is a usable timestamp (a finite number of seconds).
 *
 * @param value - The claim's value.
 * @returns `true` for a finite number.
 */
const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/**
 * Checks the claims Firebase requires of an ID token for one project:
 * `iss` and `aud` name the project, `sub` is a UID of 1 to 128 characters,
 * `exp` is in the future, and `iat` and `auth_time` are in the past.
 *
 * @param payload - The payload of a token whose signature is already verified.
 * @param projectId - The Firebase project the token must be for.
 * @param nowSeconds - The current time, in seconds since the Unix epoch.
 * @returns The typed claims, or `null` when any required claim is missing or wrong.
 */
export const validateClaims = (
  payload: Record<string, unknown>,
  projectId: string,
  nowSeconds: number,
): FirebaseIdTokenClaims | null => {
  const { iss, aud, sub, exp, iat, auth_time: authTime } = payload
  if (iss !== `${FIREBASE_ISSUER_PREFIX}${projectId}` || aud !== projectId) return null
  if (typeof sub !== 'string' || sub.length === 0 || sub.length > MAX_SUBJECT_LENGTH) return null
  if (!isTimestamp(exp) || exp <= nowSeconds) return null
  if (!isTimestamp(iat) || iat > nowSeconds + CLOCK_SKEW_SECONDS) return null
  if (!isTimestamp(authTime) || authTime > nowSeconds + CLOCK_SKEW_SECONDS) return null
  return {
    ...payload,
    iss,
    aud,
    sub,
    exp,
    iat,
    auth_time: authTime,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    email_verified:
      typeof payload.email_verified === 'boolean' ? payload.email_verified : undefined,
  }
}

/**
 * The project a token says it is for, when that differs from the configured
 * one — the signature of the most common misconfiguration (a wrong
 * `FIREBASE_PROJECT_ID`). Only a well-formed project ID is returned, so the
 * value is safe to put in a log line.
 *
 * @param payload - The payload of a token whose signature is already verified.
 * @param projectId - The configured Firebase project ID.
 * @returns The other project's ID, or `null` when the audience matches or is not a project ID.
 */
export const otherProjectOf = (
  payload: Record<string, unknown>,
  projectId: string,
): string | null => {
  const { aud } = payload
  if (typeof aud !== 'string' || aud === projectId) return null
  return /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(aud) ? aud : null
}
