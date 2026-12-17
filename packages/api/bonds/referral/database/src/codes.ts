/**
 * Cryptographically random referral codes.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'

/**
 * The 32 characters generated codes are drawn from: digits and upper-case
 * letters without the look-alikes `0`, `O`, `1` and `I`, so a code read aloud
 * or copied by hand still works.
 */
export const REFERRAL_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'

/**
 * Generates a uniformly random referral code from `node:crypto`'s CSPRNG.
 * The alphabet has 32 characters and 256 is a multiple of 32, so
 * `byte % 32` gives every character exactly the same probability.
 *
 * @param length - Number of characters (a positive integer).
 * @returns The code.
 * @throws {RangeError} When `length` is not a positive integer.
 */
export const generateReferralCode = (length: number): string => {
  if (!Number.isInteger(length) || length < 1) {
    throw new RangeError(`Code length must be a positive integer, got ${length}.`)
  }
  let code = ''
  for (const byte of randomBytes(length)) {
    code += REFERRAL_CODE_ALPHABET[byte % REFERRAL_CODE_ALPHABET.length]
  }
  return code
}
