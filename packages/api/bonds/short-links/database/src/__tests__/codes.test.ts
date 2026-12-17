/**
 * Tests for cryptographically random base62 code generation.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { BASE62_ALPHABET, generateBase62Code } from '../codes.js'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<{ randomBytes: typeof randomBytes }>()
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) }
})

const mockRandomBytes = vi.mocked(randomBytes)

describe('generateBase62Code', () => {
  afterEach(() => {
    mockRandomBytes.mockClear()
  })

  it('uses the 62 letters and digits', () => {
    expect(BASE62_ALPHABET).toHaveLength(62)
    expect(new Set(BASE62_ALPHABET).size).toBe(62)
    expect(BASE62_ALPHABET).toMatch(/^[0-9A-Za-z]+$/)
  })

  it.each([1, 6, 7, 12, 64])('returns exactly %i base62 characters', (length) => {
    const code = generateBase62Code(length)
    expect(code).toHaveLength(length)
    expect(code).toMatch(/^[0-9A-Za-z]+$/)
  })

  it('draws its randomness from node:crypto randomBytes', () => {
    generateBase62Code(7)
    expect(mockRandomBytes).toHaveBeenCalled()
  })

  it('maps kept bytes with byte % 62 and discards bytes >= 248 (no modulo bias)', () => {
    mockRandomBytes.mockImplementationOnce(() => Buffer.from([248, 255, 0, 61, 62, 247, 123, 10]))
    // Kept: 0 -> '0', 61 -> 'z', 62 -> '0', 247 -> 247 % 62 = 61 -> 'z', 123 -> 61 -> 'z', 10 -> 'A'
    expect(generateBase62Code(6)).toBe('0z0zzA')
  })

  it('draws again when a whole batch is discarded', () => {
    mockRandomBytes
      .mockImplementationOnce(() => Buffer.from([250, 251, 252, 253, 254, 255]))
      .mockImplementationOnce(() => Buffer.from([1, 2, 3, 4, 5, 6]))
    expect(generateBase62Code(3)).toBe('123')
    expect(mockRandomBytes).toHaveBeenCalledTimes(2)
  })

  it('spreads characters evenly (every symbol within 25% of the mean over 62,000 draws)', () => {
    const counts = new Map<string, number>()
    for (const char of generateBase62Code(62_000)) counts.set(char, (counts.get(char) ?? 0) + 1)
    expect(counts.size).toBe(62)
    for (const count of counts.values()) {
      expect(count).toBeGreaterThan(750)
      expect(count).toBeLessThan(1250)
    }
  })

  it('does not repeat across many generated codes', () => {
    const codes = new Set(Array.from({ length: 5000 }, () => generateBase62Code(7)))
    expect(codes.size).toBe(5000)
  })

  it.each([0, -1, 1.5, Number.NaN])('rejects the length %s', (length) => {
    expect(() => generateBase62Code(length)).toThrow(RangeError)
  })
})
