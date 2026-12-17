/**
 * Cryptographically random base62 short codes.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'

/** The 62 characters generated codes are drawn from. */
export const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/**
 * Bytes at or above this value are discarded (rejection sampling): 248 is the
 * largest multiple of 62 that fits in a byte, so `byte % 62` over the kept
 * bytes gives every character exactly the same probability.
 */
const UNBIASED_BYTE_LIMIT = 248

/**
 * Generates a uniformly random base62 code from `node:crypto`'s CSPRNG.
 *
 * @param length - Number of characters (a positive integer).
 * @returns The code.
 * @throws {RangeError} When `length` is not a positive integer.
 */
export const generateBase62Code = (length: number): string => {
  if (!Number.isInteger(length) || length < 1) {
    throw new RangeError(`Code length must be a positive integer, got ${length}.`)
  }
  let code = ''
  while (code.length < length) {
    // Over-draw so one batch almost always suffices (about 3% of bytes are discarded).
    for (const byte of randomBytes((length - code.length) * 2)) {
      if (byte >= UNBIASED_BYTE_LIMIT) continue
      code += BASE62_ALPHABET[byte % BASE62_ALPHABET.length]
      if (code.length === length) break
    }
  }
  return code
}
