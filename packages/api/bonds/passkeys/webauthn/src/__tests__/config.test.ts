/**
 * Tests for relying-party configuration and validation.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import { getSecretDefinition } from '@molecule/api-secrets'

import { getRpConfig, isValidOrigin, isValidRpId } from '../config.js'

const KEYS = ['PASSKEYS_ORIGINS', 'PASSKEYS_RP_ID', 'PASSKEYS_RP_NAME', 'APP_ORIGIN'] as const

describe('getRpConfig', () => {
  beforeEach(() => {
    for (const key of KEYS) vi.stubEnv(key, '')
    vi.mocked(trackBondFailure).mockClear()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('reads every setting from the environment', () => {
    vi.stubEnv('PASSKEYS_ORIGINS', 'https://app.example.com, http://localhost:3000/')
    vi.stubEnv('PASSKEYS_RP_ID', 'example.com')
    vi.stubEnv('PASSKEYS_RP_NAME', 'Example')
    expect(getRpConfig()).toEqual({
      rpId: 'example.com',
      rpName: 'Example',
      expectedOrigins: ['https://app.example.com', 'http://localhost:3000'],
    })
  })

  it('falls back to APP_ORIGIN, its host and the rpId', () => {
    vi.stubEnv('APP_ORIGIN', 'http://localhost:5173')
    expect(getRpConfig()).toEqual({
      rpId: 'localhost',
      rpName: 'localhost',
      expectedOrigins: ['http://localhost:5173'],
    })
  })

  it('reads the environment on each call', () => {
    vi.stubEnv('APP_ORIGIN', 'https://one.example.com')
    expect(getRpConfig().rpId).toBe('one.example.com')
    vi.stubEnv('APP_ORIGIN', 'https://two.example.com')
    expect(getRpConfig().rpId).toBe('two.example.com')
  })

  it('accepts Android app origins beside web origins', () => {
    vi.stubEnv('PASSKEYS_ORIGINS', 'android:apk-key-hash:abc_DEF-123,https://example.com')
    expect(getRpConfig()).toMatchObject({
      rpId: 'example.com',
      expectedOrigins: ['android:apk-key-hash:abc_DEF-123', 'https://example.com'],
    })
  })

  it('throws a tagged 503 naming PASSKEYS_ORIGINS when no origin is configured', () => {
    expect(() => getRpConfig()).toThrow(/PASSKEYS_ORIGINS is not set/)
    try {
      getRpConfig()
    } catch (error) {
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    }
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ bond: 'passkeys-webauthn', operation: 'getRpConfig' }),
    )
  })

  it('throws a 503 naming PASSKEYS_RP_ID when only Android origins give no host', () => {
    vi.stubEnv('PASSKEYS_ORIGINS', 'android:apk-key-hash:abc')
    expect(() => getRpConfig()).toThrow(/PASSKEYS_RP_ID is not set/)
  })

  it('throws for an origin with a path, or an invalid rpId', () => {
    vi.stubEnv('PASSKEYS_ORIGINS', 'https://app.example.com/login')
    expect(() => getRpConfig()).toThrow(/PASSKEYS_ORIGINS must list origins/)
    vi.stubEnv('PASSKEYS_ORIGINS', 'https://app.example.com')
    vi.stubEnv('PASSKEYS_RP_ID', 'https://example.com')
    expect(() => getRpConfig()).toThrow(/rpId/)
  })

  it('registers its keys with the secrets registry', () => {
    for (const key of ['PASSKEYS_ORIGINS', 'PASSKEYS_RP_ID', 'PASSKEYS_RP_NAME']) {
      expect(getSecretDefinition(key)).toMatchObject({ key, required: false })
    }
  })
})

describe('validators', () => {
  it.each(['example.com', 'localhost', 'a-b.c-d.example', 'xn--bcher-kva.example'])(
    'accepts rpId %s',
    (value) => {
      expect(isValidRpId(value)).toBe(true)
    },
  )

  it.each([
    '',
    'Example.com',
    'example.com.',
    '-a.com',
    'a..com',
    '10.0.0.1',
    'example.com:443',
    42,
  ])('refuses rpId %s', (value) => {
    expect(isValidRpId(value)).toBe(false)
  })

  it.each(['https://app.example.com', 'http://localhost:3000', 'android:apk-key-hash:x-Y_z'])(
    'accepts origin %s',
    (value) => {
      expect(isValidOrigin(value)).toBe(true)
    },
  )

  it.each([
    'https://app.example.com/',
    'https://APP.example.com',
    'https://app.example.com:443',
    'ftp://example.com',
    'app.example.com',
    'null',
    undefined,
  ])('refuses origin %s', (value) => {
    expect(isValidOrigin(value)).toBe(false)
  })
})
