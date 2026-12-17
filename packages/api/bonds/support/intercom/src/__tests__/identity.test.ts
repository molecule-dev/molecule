/**
 * Tests for the Intercom Messenger identity verification hash.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createIdentityVerificationHash } from '../index.js'

const SECRET = 'test-intercom-identity-secret'

describe('createIdentityVerificationHash', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.INTERCOM_IDENTITY_SECRET
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('returns the hex HMAC-SHA256 of the user id', () => {
    const hash = createIdentityVerificationHash('user_123', SECRET)

    expect(hash).toBe(createHmac('sha256', SECRET).update('user_123').digest('hex'))
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('matches a known vector', () => {
    // RFC 4231 test case 2: key "Jefe", data "what do ya want for nothing?".
    expect(createIdentityVerificationHash('what do ya want for nothing?', 'Jefe')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    )
  })

  it('hashes the identifier exactly, by its UTF-8 bytes (no trimming or case folding)', () => {
    expect(createIdentityVerificationHash('Ada@Example.com', SECRET)).not.toBe(
      createIdentityVerificationHash('ada@example.com', SECRET),
    )
    expect(createIdentityVerificationHash(' user_123', SECRET)).not.toBe(
      createIdentityVerificationHash('user_123', SECRET),
    )
    expect(createIdentityVerificationHash('zoë', SECRET)).toBe(
      createHmac('sha256', SECRET).update(Buffer.from('zoë', 'utf8')).digest('hex'),
    )
  })

  it('reads INTERCOM_IDENTITY_SECRET on each call when no secret is passed', () => {
    process.env.INTERCOM_IDENTITY_SECRET = SECRET
    const first = createIdentityVerificationHash('user_123')
    process.env.INTERCOM_IDENTITY_SECRET = 'rotated-secret'

    expect(first).toBe(createIdentityVerificationHash('user_123', SECRET))
    expect(createIdentityVerificationHash('user_123')).toBe(
      createIdentityVerificationHash('user_123', 'rotated-secret'),
    )
  })

  it('throws the tagged config-missing error when no secret is configured', () => {
    let error: unknown
    try {
      createIdentityVerificationHash('user_123')
    } catch (caught) {
      error = caught
    }

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toContain('INTERCOM_IDENTITY_SECRET')
  })

  it.each([
    ['an empty string', ''],
    ['a number', 123],
    ['undefined', undefined],
  ])('throws a TypeError for %s', (_label, identifier) => {
    expect(() => createIdentityVerificationHash(identifier as unknown as string, SECRET)).toThrow(
      /String\(user\.id\)/,
    )
  })
})
