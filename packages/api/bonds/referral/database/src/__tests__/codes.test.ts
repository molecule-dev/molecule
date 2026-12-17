/**
 * Tests for the random referral-code generator.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { REFERRAL_CODE_PATTERN } from '@molecule/api-referral'

import { generateReferralCode, REFERRAL_CODE_ALPHABET } from '../codes.js'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<{ randomBytes: typeof randomBytes }>()
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) }
})

describe('REFERRAL_CODE_ALPHABET', () => {
  it('has 32 distinct characters, so byte % 32 is unbiased', () => {
    expect(REFERRAL_CODE_ALPHABET).toHaveLength(32)
    expect(new Set(REFERRAL_CODE_ALPHABET).size).toBe(32)
    expect(256 % REFERRAL_CODE_ALPHABET.length).toBe(0)
  })

  it('leaves out the look-alikes 0, O, 1 and I', () => {
    for (const lookAlike of ['0', 'O', '1', 'I']) {
      expect(REFERRAL_CODE_ALPHABET).not.toContain(lookAlike)
    }
  })
})

describe('generateReferralCode', () => {
  afterEach(() => {
    vi.mocked(randomBytes).mockClear()
  })

  it('returns a code of the requested length that the core accepts', () => {
    for (const length of [6, 8, 32]) {
      const code = generateReferralCode(length)
      expect(code).toHaveLength(length)
      expect([...code].every((char) => REFERRAL_CODE_ALPHABET.includes(char))).toBe(true)
      expect(REFERRAL_CODE_PATTERN.test(code)).toBe(true)
    }
  })

  it('draws its randomness from node:crypto randomBytes', () => {
    generateReferralCode(8)

    expect(randomBytes).toHaveBeenCalledWith(8)
  })

  it('maps each byte to alphabet[byte % 32]', () => {
    vi.mocked(randomBytes).mockImplementationOnce(() => Buffer.from([0, 31, 32, 255]))

    expect(generateReferralCode(4)).toBe(
      `${REFERRAL_CODE_ALPHABET[0]}${REFERRAL_CODE_ALPHABET[31]}${REFERRAL_CODE_ALPHABET[0]}${REFERRAL_CODE_ALPHABET[31]}`,
    )
  })

  it('uses every character of the alphabet over many draws', () => {
    const seen = new Set(Array.from({ length: 200 }, () => generateReferralCode(8)).join(''))

    expect(seen.size).toBe(32)
  })

  it('refuses a non-positive or fractional length', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => generateReferralCode(bad)).toThrow(RangeError)
    }
  })
})
