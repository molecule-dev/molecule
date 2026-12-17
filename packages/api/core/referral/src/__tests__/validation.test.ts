/**
 * Tests for the shared referral-code rules.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { ReferralError } from '../errors.js'
import type { ReferralCode } from '../types.js'
import {
  getReferralCodeUnavailableReason,
  isReferralCodeUsable,
  MAX_REFERRAL_CODE_LENGTH,
  MIN_REFERRAL_CODE_LENGTH,
  normalizeReferralCode,
  REFERRAL_CODE_PATTERN,
  validateReferralCode,
} from '../validation.js'

const NOW = new Date('2026-12-17T12:00:00.000Z')

/**
 * Builds a usable code.
 *
 * @param overrides - Fields to replace.
 * @returns The code.
 */
const makeCode = (overrides: Partial<ReferralCode> = {}): ReferralCode => ({
  id: '6f1c1f6e-1d2b-4c35-9d55-0a4f4b8c2e11',
  userId: 'user-1',
  code: 'ALICE-2026',
  active: true,
  maxUses: null,
  uses: 0,
  expiresAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
})

describe('normalizeReferralCode', () => {
  it('trims and upper-cases a typed code', () => {
    expect(normalizeReferralCode(' alice-2026 ')).toBe('ALICE-2026')
    expect(normalizeReferralCode('\tAbC_d\n')).toBe('ABC_D')
  })

  it(`accepts ${MIN_REFERRAL_CODE_LENGTH} to ${MAX_REFERRAL_CODE_LENGTH} characters`, () => {
    expect(normalizeReferralCode('a'.repeat(MIN_REFERRAL_CODE_LENGTH))).toBe('AAAA')
    expect(normalizeReferralCode('b'.repeat(MAX_REFERRAL_CODE_LENGTH))).toBe(
      'B'.repeat(MAX_REFERRAL_CODE_LENGTH),
    )
    expect(normalizeReferralCode('a'.repeat(MIN_REFERRAL_CODE_LENGTH - 1))).toBeNull()
    expect(normalizeReferralCode('b'.repeat(MAX_REFERRAL_CODE_LENGTH + 1))).toBeNull()
  })

  it('refuses characters outside letters, digits, "_" and "-"', () => {
    for (const bad of ['ali ce', 'alice!', "a'; DROP TABLE x;--", 'ali%ce', 'a/b/c/d', 'ålice']) {
      expect(normalizeReferralCode(bad)).toBeNull()
    }
  })

  it('refuses non-ASCII letters that upper-case to ASCII', () => {
    // 'ı'.toUpperCase() === 'I' and 'ſ'.toUpperCase() === 'S'.
    expect(normalizeReferralCode('alıce')).toBeNull()
    expect(normalizeReferralCode('ſale')).toBeNull()
  })

  it('refuses non-strings', () => {
    for (const bad of [undefined, null, 1234, {}, ['ABCD'], true]) {
      expect(normalizeReferralCode(bad)).toBeNull()
    }
  })

  it('always returns a code matching REFERRAL_CODE_PATTERN', () => {
    expect(REFERRAL_CODE_PATTERN.test(normalizeReferralCode('mixed-Case_99') ?? '')).toBe(true)
  })
})

describe('validateReferralCode', () => {
  it('returns the normalized code', () => {
    expect(validateReferralCode('spring_sale')).toBe('SPRING_SALE')
  })

  it('throws invalid_code (400) for a malformed code', () => {
    let caught: unknown
    try {
      validateReferralCode('no')
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(ReferralError)
    expect((caught as ReferralError).code).toBe('invalid_code')
    expect((caught as ReferralError).statusCode).toBe(400)
  })
})

describe('getReferralCodeUnavailableReason / isReferralCodeUsable', () => {
  it('accepts an active, unexpired code under its limit', () => {
    const code = makeCode({ maxUses: 3, uses: 2, expiresAt: '2026-12-18T00:00:00.000Z' })

    expect(getReferralCodeUnavailableReason(code, NOW)).toBeNull()
    expect(isReferralCodeUsable(code, NOW)).toBe(true)
  })

  it('reports an inactive code first', () => {
    const code = makeCode({ active: false, uses: 5, maxUses: 5, expiresAt: '2020-01-01T00:00:00Z' })

    expect(getReferralCodeUnavailableReason(code, NOW)).toBe('code_inactive')
    expect(isReferralCodeUsable(code, NOW)).toBe(false)
  })

  it('treats a code expiring exactly now as expired', () => {
    expect(getReferralCodeUnavailableReason(makeCode({ expiresAt: NOW.toISOString() }), NOW)).toBe(
      'code_expired',
    )
  })

  it('treats an unreadable expiry as expired (fails closed)', () => {
    expect(getReferralCodeUnavailableReason(makeCode({ expiresAt: 'not a date' }), NOW)).toBe(
      'code_expired',
    )
  })

  it('reports a used-up code', () => {
    expect(getReferralCodeUnavailableReason(makeCode({ maxUses: 2, uses: 2 }), NOW)).toBe(
      'code_exhausted',
    )
    expect(getReferralCodeUnavailableReason(makeCode({ maxUses: 2, uses: 3 }), NOW)).toBe(
      'code_exhausted',
    )
  })

  it('treats a missing maxUses / expiresAt as unlimited', () => {
    const code = makeCode({ uses: 10_000 })
    delete code.maxUses
    delete code.expiresAt

    expect(isReferralCodeUsable(code, NOW)).toBe(true)
  })

  it('uses the current time by default', () => {
    expect(isReferralCodeUsable(makeCode({ expiresAt: '2000-01-01T00:00:00.000Z' }))).toBe(false)
    expect(isReferralCodeUsable(makeCode({ expiresAt: '2999-01-01T00:00:00.000Z' }))).toBe(true)
  })
})
