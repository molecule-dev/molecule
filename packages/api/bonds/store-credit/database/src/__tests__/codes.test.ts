/**
 * Tests for gift-card code generation, formatting and hashing.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { normalizeGiftCardCode } from '@molecule/api-store-credit'

import {
  formatGiftCardCode,
  generateGiftCardCode,
  GIFT_CARD_CODE_ALPHABET,
  GIFT_CARD_CODE_LENGTH,
  hashGiftCardCode,
  isGeneratedCodeFormat,
} from '../codes.js'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<{ randomBytes: typeof randomBytes }>()
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) }
})

describe('gift-card codes', () => {
  afterEach(() => {
    vi.mocked(randomBytes).mockClear()
  })

  it('draws from 32 distinct symbols with no look-alikes', () => {
    expect(GIFT_CARD_CODE_ALPHABET).toHaveLength(32)
    expect(new Set(GIFT_CARD_CODE_ALPHABET).size).toBe(32)
    for (const lookAlike of ['0', 'O', '1', 'I']) {
      expect(GIFT_CARD_CODE_ALPHABET).not.toContain(lookAlike)
    }
    expect(GIFT_CARD_CODE_ALPHABET).toMatch(/^[2-9A-Z]+$/)
  })

  it('generates 20-character codes (100 random bits) in the issued format', () => {
    expect(GIFT_CARD_CODE_LENGTH).toBe(20)
    const codes = new Set<string>()
    for (let index = 0; index < 200; index++) {
      const code = generateGiftCardCode()
      expect(code).toHaveLength(20)
      expect(isGeneratedCodeFormat(code)).toBe(true)
      codes.add(code)
    }
    expect(codes.size).toBe(200)
  })

  it('maps every byte value to a symbol with exactly equal weight (no modulo bias)', () => {
    const hits = new Map<string, number>()
    for (let byte = 0; byte < 256; byte++) {
      vi.mocked(randomBytes).mockImplementationOnce(() => Buffer.alloc(GIFT_CARD_CODE_LENGTH, byte))
      const symbol = generateGiftCardCode()[0]
      hits.set(symbol, (hits.get(symbol) ?? 0) + 1)
    }
    expect(hits.size).toBe(32)
    expect([...hits.values()].every((count) => count === 8)).toBe(true)
  })

  it('draws from the CSPRNG: one 20-byte randomBytes call per code', () => {
    generateGiftCardCode()
    expect(vi.mocked(randomBytes)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(randomBytes)).toHaveBeenCalledWith(GIFT_CARD_CODE_LENGTH)
  })

  it('formats in hyphenated groups of 4 that normalize back to the code', () => {
    expect(formatGiftCardCode('7KQM3XWD9TPAHC4NB2RF')).toBe('7KQM-3XWD-9TPA-HC4N-B2RF')
    const code = generateGiftCardCode()
    expect(normalizeGiftCardCode(formatGiftCardCode(code))).toBe(code)
    expect(normalizeGiftCardCode(formatGiftCardCode(code).toLowerCase())).toBe(code)
  })

  it.each([
    ['lower case', '7kqm3xwd9tpahc4nb2rf'],
    ['19 characters', '7KQM3XWD9TPAHC4NB2R'],
    ['21 characters', '7KQM3XWD9TPAHC4NB2RFA'],
    ['a zero', '0KQM3XWD9TPAHC4NB2RF'],
    ['a letter O', 'OKQM3XWD9TPAHC4NB2RF'],
    ['a one', '1KQM3XWD9TPAHC4NB2RF'],
    ['a letter I', 'IKQM3XWD9TPAHC4NB2RF'],
    ['hyphens', '7KQM-3XWD-9TPA-HC4N-B2RF'],
  ])('isGeneratedCodeFormat rejects %s', (_label, code) => {
    expect(isGeneratedCodeFormat(code)).toBe(false)
  })

  it('hashes with SHA-256 to 64 lower-case hex characters', () => {
    // FIPS 180-2 test vector for "abc".
    expect(hashGiftCardCode('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    const hash = hashGiftCardCode('7KQM3XWD9TPAHC4NB2RF')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toBe(hashGiftCardCode('7KQM3XWD9TPAHC4NB2RG'))
  })
})
