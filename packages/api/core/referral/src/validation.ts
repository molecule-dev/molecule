/**
 * Shared referral-code rules every bond applies, so codes look and match the
 * same way whichever provider is bonded.
 *
 * @module
 */

import { ReferralError } from './errors.js'
import type { ReferralCode, ReferralErrorCode } from './types.js'

/** Shortest accepted code. */
export const MIN_REFERRAL_CODE_LENGTH = 4

/** Longest accepted code. */
export const MAX_REFERRAL_CODE_LENGTH = 32

/**
 * A stored referral code: 4 to 32 upper-case letters, digits, `_` or `-`.
 * Every code a provider returns matches it.
 */
export const REFERRAL_CODE_PATTERN = /^[A-Z0-9_-]{4,32}$/

/** A code as a person may type it, before upper-casing: ASCII letters in either case. */
const TYPED_CODE_PATTERN = /^[A-Za-z0-9_-]{4,32}$/

/**
 * Normalizes a code as typed or pasted: trims surrounding whitespace and
 * upper-cases it, so `' alice-2026 '` and `'ALICE-2026'` are the same code.
 *
 * @param value - The untrusted input.
 * @returns The normalized code, or `null` when it is not a string of 4 to 32
 *   ASCII letters, digits, `_` or `-`.
 */
export const normalizeReferralCode = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  // Test the ASCII pattern BEFORE upper-casing: `'ı'.toUpperCase()` is `'I'`.
  return TYPED_CODE_PATTERN.test(trimmed) ? trimmed.toUpperCase() : null
}

/**
 * Normalizes a custom code for storage, or throws.
 *
 * @param value - The untrusted input.
 * @returns The normalized (upper-case) code.
 * @throws {ReferralError} `invalid_code` (400) when the code is not 4 to 32
 *   letters, digits, `_` or `-`.
 */
export const validateReferralCode = (value: unknown): string => {
  const code = normalizeReferralCode(value)
  if (code === null) {
    throw new ReferralError(
      'invalid_code',
      `A referral code must be ${MIN_REFERRAL_CODE_LENGTH} to ${MAX_REFERRAL_CODE_LENGTH} letters, digits, "_" or "-".`,
    )
  }
  return code
}

/**
 * Says why a code cannot attribute a signup right now.
 *
 * @param code - The code.
 * @param now - The current time.
 * @returns `'code_inactive'`, `'code_expired'` or `'code_exhausted'`, or
 *   `null` when the code is usable.
 */
export const getReferralCodeUnavailableReason = (
  code: ReferralCode,
  now: Date = new Date(),
): Extract<ReferralErrorCode, 'code_inactive' | 'code_expired' | 'code_exhausted'> | null => {
  if (!code.active) return 'code_inactive'
  if (
    code.expiresAt !== null &&
    code.expiresAt !== undefined &&
    !(Date.parse(code.expiresAt) > now.getTime())
  ) {
    return 'code_expired'
  }
  if (code.maxUses !== null && code.maxUses !== undefined && code.uses >= code.maxUses) {
    return 'code_exhausted'
  }
  return null
}

/**
 * Checks whether a code can attribute a signup right now: active, not
 * expired and under its use limit. Use it to tell a visitor whether the code
 * they entered works; `attributeSignup()` enforces the same rules atomically.
 *
 * @param code - The code.
 * @param now - The current time.
 * @returns `true` when the code is usable.
 */
export const isReferralCodeUsable = (code: ReferralCode, now: Date = new Date()): boolean => {
  return getReferralCodeUnavailableReason(code, now) === null
}
