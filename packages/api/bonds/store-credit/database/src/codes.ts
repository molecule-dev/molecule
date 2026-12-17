/**
 * Gift-card code generation and hashing.
 *
 * Codes are 20 characters from a 32-symbol alphabet with no look-alikes
 * (no `0`/`O`, no `1`/`I`): 100 random bits. The database stores only the
 * SHA-256 of the normalized code and its last 4 characters, so even with
 * those 4 known, 80 unknown bits stand between a leaked row and a usable
 * code — far beyond any brute force.
 *
 * @module
 */

import { createHash, randomBytes } from 'node:crypto'

/** The 32 symbols codes are drawn from: digits 2-9 and A-Z without I and O. */
export const GIFT_CARD_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'

/** Characters in a code (separators excluded). */
export const GIFT_CARD_CODE_LENGTH = 20

/** Characters per hyphen-separated group in a formatted code. */
const GROUP_SIZE = 4

/** A normalized code this bond can have issued. */
const GENERATED_CODE_PATTERN = /^[2-9A-HJ-NP-Z]{20}$/

/**
 * Generates a uniformly random normalized code from `node:crypto`'s CSPRNG.
 * The alphabet has exactly 32 symbols and 256 is a multiple of 32, so
 * `byte & 31` gives every symbol the same probability (no modulo bias).
 *
 * @returns A 20-character normalized code (no separators).
 */
export const generateGiftCardCode = (): string => {
  let code = ''
  for (const byte of randomBytes(GIFT_CARD_CODE_LENGTH)) {
    code += GIFT_CARD_CODE_ALPHABET[byte & 31]
  }
  return code
}

/**
 * Formats a normalized code for people: groups of 4 joined by hyphens
 * (`7KQM-3XWD-9TPA-HC4N-B2RF`).
 *
 * @param normalized - A normalized code.
 * @returns The formatted code.
 */
export const formatGiftCardCode = (normalized: string): string => {
  const groups: string[] = []
  for (let index = 0; index < normalized.length; index += GROUP_SIZE) {
    groups.push(normalized.slice(index, index + GROUP_SIZE))
  }
  return groups.join('-')
}

/**
 * Checks whether a normalized code has the shape this bond issues, so a
 * lookup for anything else can answer "not found" without a query.
 *
 * @param normalized - A normalized code (from `normalizeGiftCardCode`).
 * @returns `true` for 20 characters from `GIFT_CARD_CODE_ALPHABET`.
 */
export const isGeneratedCodeFormat = (normalized: string): boolean => {
  return GENERATED_CODE_PATTERN.test(normalized)
}

/**
 * Hashes a normalized code for storage and lookup.
 *
 * @param normalized - A normalized code (from `normalizeGiftCardCode`).
 * @returns The lower-case hex SHA-256 digest (64 characters).
 */
export const hashGiftCardCode = (normalized: string): string => {
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}
