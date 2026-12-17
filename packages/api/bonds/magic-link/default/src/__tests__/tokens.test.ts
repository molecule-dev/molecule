/**
 * Tests for token generation, hashing and constant-time comparison.
 *
 * @module
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  generateMagicLinkToken,
  hashMagicLinkToken,
  isMagicLinkTokenFormat,
  MAGIC_LINK_TOKEN_BYTES,
  tokenHashesMatch,
} from '../tokens.js'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<{
    randomBytes: typeof randomBytes
    timingSafeEqual: typeof timingSafeEqual
  }>()
  return {
    ...actual,
    randomBytes: vi.fn(actual.randomBytes),
    timingSafeEqual: vi.fn(actual.timingSafeEqual),
  }
})

const SHA256_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'

describe('generateMagicLinkToken', () => {
  afterEach(() => {
    vi.mocked(randomBytes).mockClear()
  })

  it('draws 32 random bytes and encodes them as unpadded base64url', () => {
    const token = generateMagicLinkToken()

    expect(MAGIC_LINK_TOKEN_BYTES).toBe(32)
    expect(randomBytes).toHaveBeenCalledWith(32)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(token, 'base64url')).toHaveLength(32)
  })

  it('encodes exactly the bytes randomBytes returned', () => {
    const bytes = Buffer.alloc(32, 0xfb)
    vi.mocked(randomBytes).mockImplementationOnce(() => bytes)

    expect(generateMagicLinkToken()).toBe(bytes.toString('base64url'))
  })

  it('never repeats a token', () => {
    const tokens = new Set(Array.from({ length: 1000 }, () => generateMagicLinkToken()))

    expect(tokens.size).toBe(1000)
  })
})

describe('isMagicLinkTokenFormat', () => {
  it('accepts issued tokens', () => {
    expect(isMagicLinkTokenFormat(generateMagicLinkToken())).toBe(true)
    expect(isMagicLinkTokenFormat('A'.repeat(43))).toBe(true)
    expect(isMagicLinkTokenFormat('-_'.repeat(21) + 'x')).toBe(true)
  })

  it.each([
    ['a non-string', 42],
    ['undefined', undefined],
    ['an object', { token: 'x' }],
    ['an empty string', ''],
    ['one character short', 'A'.repeat(42)],
    ['one character long', 'A'.repeat(44)],
    ['padded base64', `${'A'.repeat(42)}=`],
    ['standard base64 characters', `${'A'.repeat(42)}+`],
    ['a trailing newline', `${'A'.repeat(43)}\n`],
  ])('refuses %s', (_label, value) => {
    expect(isMagicLinkTokenFormat(value)).toBe(false)
  })
})

describe('hashMagicLinkToken', () => {
  it('returns lowercase hex SHA-256', () => {
    expect(hashMagicLinkToken('abc')).toBe(SHA256_ABC)
  })

  it('differs from the token and between tokens', () => {
    const token = generateMagicLinkToken()

    expect(hashMagicLinkToken(token)).toMatch(/^[0-9a-f]{64}$/)
    expect(hashMagicLinkToken(token)).not.toContain(token)
    expect(hashMagicLinkToken(token)).not.toBe(hashMagicLinkToken(generateMagicLinkToken()))
  })
})

describe('tokenHashesMatch', () => {
  afterEach(() => {
    vi.mocked(timingSafeEqual).mockClear()
  })

  it('matches equal hashes with timingSafeEqual', () => {
    expect(tokenHashesMatch(SHA256_ABC, SHA256_ABC)).toBe(true)
    expect(timingSafeEqual).toHaveBeenCalledTimes(1)
  })

  it('rejects different hashes with timingSafeEqual', () => {
    const other = hashMagicLinkToken('abd')

    expect(tokenHashesMatch(SHA256_ABC, other)).toBe(false)
    expect(timingSafeEqual).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a short stored hash', SHA256_ABC.slice(0, 63), SHA256_ABC],
    ['a long computed hash', SHA256_ABC, `${SHA256_ABC}0`],
    ['an uppercase stored hash', SHA256_ABC.toUpperCase(), SHA256_ABC],
    ['a non-hex stored hash', `${SHA256_ABC.slice(0, 63)}g`, SHA256_ABC],
    ['an empty stored hash', '', SHA256_ABC],
  ])('rejects %s without throwing', (_label, stored, computed) => {
    expect(tokenHashesMatch(stored, computed)).toBe(false)
    expect(timingSafeEqual).not.toHaveBeenCalled()
  })
})
