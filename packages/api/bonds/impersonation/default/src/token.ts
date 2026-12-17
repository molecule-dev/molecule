/**
 * Session tokens: `<session id>.<256-bit random secret>`.
 *
 * The session id (a UUID) lets the provider find the stored record without
 * a lookup keyed on secret material; the whole token is stored only as its
 * SHA-256 hash and compared in constant time.
 *
 * @module
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

/** Random bytes in every token's secret part (256 bits). */
export const TOKEN_SECRET_BYTES = 32

const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

/** Matches a session id issued by this provider. */
export const SESSION_ID_PATTERN = new RegExp(`^${UUID_SOURCE}$`)

/** Matches a whole token: the session id, a dot, and 43 base64url characters (32 bytes). */
const TOKEN_PATTERN = new RegExp(`^(${UUID_SOURCE})\\.[A-Za-z0-9_-]{43}$`)

/** Exact length of every token: 36 (UUID) + 1 (dot) + 43 (secret). */
const TOKEN_LENGTH = 80

const HASH_PATTERN = /^[0-9a-f]{64}$/

/**
 * A freshly issued token with its session id and hash.
 */
export interface IssuedToken {
  /** The new session id. */
  sessionId: string

  /** The bearer token to return to the caller once. */
  token: string

  /** Lowercase hex SHA-256 of the token: the only form that is stored. */
  tokenHash: string
}

/**
 * Hashes a token for storage or comparison.
 *
 * @param token - The token.
 * @returns Lowercase hex SHA-256 of the token.
 */
export const hashToken = (token: string): string => {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * Issues a new session id and token from the system CSPRNG.
 *
 * @returns The session id, the token and the token's hash.
 */
export const issueToken = (): IssuedToken => {
  const sessionId = randomUUID()
  const secret = randomBytes(TOKEN_SECRET_BYTES).toString('base64url')
  const token = `${sessionId}.${secret}`
  return { sessionId, token, tokenHash: hashToken(token) }
}

/**
 * Reads the session id out of a well-formed token.
 *
 * @param token - Untrusted input.
 * @returns The session id, or `null` when the input is not a well-formed token.
 */
export const parseTokenSessionId = (token: unknown): string | null => {
  if (typeof token !== 'string' || token.length !== TOKEN_LENGTH) {
    return null
  }
  const match = TOKEN_PATTERN.exec(token)
  return match ? (match[1] ?? null) : null
}

/**
 * Checks a presented token against a stored hash in constant time.
 *
 * @param token - The presented token.
 * @param storedHash - The stored lowercase hex SHA-256.
 * @returns `true` when the token hashes to `storedHash`.
 */
export const tokenMatchesHash = (token: string, storedHash: string): boolean => {
  if (!HASH_PATTERN.test(storedHash)) {
    return false
  }
  const expected = Buffer.from(storedHash, 'hex')
  const actual = createHash('sha256').update(token, 'utf8').digest()
  return timingSafeEqual(actual, expected)
}
