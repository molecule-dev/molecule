/**
 * Token generation, hashing and constant-time comparison on `node:crypto`.
 *
 * @module
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** Bytes of randomness in every token (256 bits). */
export const TOKEN_BYTES = 32

/** A token as issued: 32 random bytes, base64url without padding (43 characters). */
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/

/** Bytes in a SHA-256 digest. */
const SHA256_BYTES = 32

/** A stored token hash: lowercase hex SHA-256 (64 characters). */
const TOKEN_HASH_FORMAT = /^[0-9a-f]{64}$/

/**
 * Generates a new raw token: 256 bits from the OS CSPRNG, base64url-encoded.
 *
 * @returns A 43-character URL-safe token.
 */
export function generateToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url')
}

/**
 * Checks whether a value has the exact shape of an issued token, so malformed
 * input (wrong type, wrong length, padding, stray characters) is rejected
 * before any hashing or store lookup.
 *
 * @param value - Any value, e.g. a token read from a request body.
 * @returns `true` if `value` is a 43-character base64url string.
 */
export function isWellFormedToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_FORMAT.test(value)
}

/**
 * Hashes a token with SHA-256. Only this hash is ever stored.
 *
 * @param token - The raw token.
 * @returns The 32-byte digest.
 */
export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

/**
 * Compares a stored hex hash with a computed digest in constant time.
 *
 * @param storedHash - The record's lowercase hex SHA-256.
 * @param digest - The SHA-256 digest of the presented token.
 * @returns `true` only if both hashes are well-formed and identical.
 */
export function tokenHashMatches(storedHash: string, digest: Buffer): boolean {
  if (!TOKEN_HASH_FORMAT.test(storedHash) || digest.length !== SHA256_BYTES) return false
  return timingSafeEqual(Buffer.from(storedHash, 'hex'), digest)
}
