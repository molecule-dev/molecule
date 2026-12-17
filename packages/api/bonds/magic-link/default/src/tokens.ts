/**
 * Token generation, hashing and constant-time hash comparison.
 *
 * @module
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** Random bytes per token: 32 bytes = 256 bits. */
export const MAGIC_LINK_TOKEN_BYTES = 32

/** A token as this bond issues it: 32 bytes in unpadded base64url (43 characters). */
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/

/** A stored token hash: lowercase hex SHA-256. */
const HASH_FORMAT = /^[0-9a-f]{64}$/

/**
 * Generates a new token: 256 cryptographically random bits, URL-safe.
 *
 * @returns The token (43 base64url characters).
 */
export const generateMagicLinkToken = (): string => {
  return randomBytes(MAGIC_LINK_TOKEN_BYTES).toString('base64url')
}

/**
 * Checks that a value has the shape of a token this bond issues, before any
 * hashing or store lookup.
 *
 * @param value - The submitted value.
 * @returns `true` for a 43-character base64url string.
 */
export const isMagicLinkTokenFormat = (value: unknown): value is string => {
  return typeof value === 'string' && TOKEN_FORMAT.test(value)
}

/**
 * Hashes a token for storage and lookup.
 *
 * @param token - The token.
 * @returns Lowercase hex SHA-256 of the token.
 */
export const hashMagicLinkToken = (token: string): string => {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * Compares a stored hash with a computed one in constant time.
 *
 * @param storedHash - The hash read from the store.
 * @param computedHash - The hash of the submitted token.
 * @returns `true` when both are well-formed and equal.
 */
export const tokenHashesMatch = (storedHash: string, computedHash: string): boolean => {
  if (!HASH_FORMAT.test(storedHash) || !HASH_FORMAT.test(computedHash)) return false
  return timingSafeEqual(Buffer.from(storedHash, 'hex'), Buffer.from(computedHash, 'hex'))
}
