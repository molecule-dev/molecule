/**
 * Tests for token generation, hashing and constant-time comparison.
 *
 * @module
 */

import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  generateToken,
  hashToken,
  isWellFormedToken,
  TOKEN_BYTES,
  tokenHashMatches,
} from '../tokens.js'

describe('generateToken', () => {
  it('returns 256 bits as 43 base64url characters with no padding', () => {
    const token = generateToken()

    expect(TOKEN_BYTES).toBe(32)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(token, 'base64url')).toHaveLength(32)
    expect(Buffer.from(token, 'base64url').toString('base64url')).toBe(token)
  })

  it('never repeats', () => {
    const tokens = new Set(Array.from({ length: 1_000 }, () => generateToken()))
    expect(tokens.size).toBe(1_000)
  })
})

describe('isWellFormedToken', () => {
  it('accepts an issued token', () => {
    expect(isWellFormedToken(generateToken())).toBe(true)
  })

  it.each([
    ['too short', 'a'.repeat(42)],
    ['too long', 'a'.repeat(44)],
    ['padded', `${'a'.repeat(42)}=`],
    ['standard base64 alphabet', `${'a'.repeat(42)}+`],
    ['slash', `${'a'.repeat(42)}/`],
    ['inner space', `${'a'.repeat(21)} ${'a'.repeat(21)}`],
    ['empty', ''],
  ])('rejects a string that is %s', (_label, value) => {
    expect(isWellFormedToken(value)).toBe(false)
  })

  it.each([[undefined], [null], [42], [{}], [['a'.repeat(43)]]])('rejects %j', (value) => {
    expect(isWellFormedToken(value)).toBe(false)
  })
})

describe('hashToken', () => {
  it('is SHA-256 of the UTF-8 token', () => {
    const token = generateToken()
    expect(hashToken(token).toString('hex')).toBe(createHash('sha256').update(token).digest('hex'))
  })

  it('matches the published SHA-256 test vector for "abc"', () => {
    expect(hashToken('abc').toString('hex')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })
})

describe('tokenHashMatches', () => {
  const digest = hashToken('token')
  const hex = digest.toString('hex')

  it('accepts the identical hash', () => {
    expect(tokenHashMatches(hex, digest)).toBe(true)
  })

  it('rejects a hash that differs in one nibble', () => {
    const changed = `${hex.slice(0, -1)}${hex.endsWith('0') ? '1' : '0'}`
    expect(tokenHashMatches(changed, digest)).toBe(false)
  })

  it.each([
    ['uppercase hex', hex.toUpperCase()],
    ['truncated', hex.slice(0, 62)],
    ['too long', `${hex}00`],
    ['non-hex', `${hex.slice(0, 63)}g`],
    ['empty', ''],
  ])('rejects a stored hash that is %s without throwing', (_label, stored) => {
    expect(tokenHashMatches(stored, digest)).toBe(false)
  })

  it('rejects a digest of the wrong length without throwing', () => {
    expect(tokenHashMatches(hex, digest.subarray(0, 16))).toBe(false)
  })
})
