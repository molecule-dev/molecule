/**
 * Dedicated tests for 2FA recovery code generation, keyed HMAC-SHA256 hashing,
 * secret resolution precedence, and legacy salted SHA-256 backward compatibility.
 */

import crypto from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetLogger } = vi.hoisted(() => ({
  mockGetLogger: vi.fn(() => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  })),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: mockGetLogger,
}))

import {
  configureUserResource,
  DEFAULT_RECOVERY_CODE_LENGTH,
  MIN_RECOVERY_CODE_LENGTH,
  resetUserResourceHooks,
} from '../../hooks.js'
import {
  generateRecoveryCodes,
  hashRecoveryCode,
  matchAndRemoveRecoveryCode,
  normalizeRecoveryCode,
  RECOVERY_CODE_HMAC_PREFIX,
  resolveRecoveryCodeSecret,
} from '../recoveryCodes.js'

const savedRecoverySecret = process.env.TWO_FACTOR_RECOVERY_SECRET
const savedJwtSecret = process.env.JWT_SECRET

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.TWO_FACTOR_RECOVERY_SECRET
  delete process.env.JWT_SECRET
  resetUserResourceHooks()
})

afterEach(() => {
  if (savedRecoverySecret === undefined) delete process.env.TWO_FACTOR_RECOVERY_SECRET
  else process.env.TWO_FACTOR_RECOVERY_SECRET = savedRecoverySecret
  if (savedJwtSecret === undefined) delete process.env.JWT_SECRET
  else process.env.JWT_SECRET = savedJwtSecret
  resetUserResourceHooks()
  vi.restoreAllMocks()
})

describe('recoveryCodes — length, grouping, and entropy', () => {
  it('defaults to 20 unambiguous characters formatted in 4-character groups (~99 bits)', () => {
    expect(DEFAULT_RECOVERY_CODE_LENGTH).toBe(20)
    expect(MIN_RECOVERY_CODE_LENGTH).toBe(8)

    const { codes, hashes } = generateRecoveryCodes()
    expect(codes).toHaveLength(10)
    expect(hashes).toHaveLength(10)
    expect(new Set(codes).size).toBe(10)

    for (const code of codes) {
      expect(code).toMatch(
        /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){4}$/,
      )
      expect(normalizeRecoveryCode(code)).toHaveLength(20)
      expect(code).not.toMatch(/[01OIL]/)
    }
  })

  it('supports custom recoveryCodeLength via options and global hooks, clamping below minimum 8', () => {
    const { codes: len12 } = generateRecoveryCodes(3, { length: 12 })
    for (const code of len12) {
      expect(code).toMatch(
        /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/,
      )
      expect(normalizeRecoveryCode(code)).toHaveLength(12)
    }

    // Non-multiple of 4 formats cleanly into 4-char groups plus trailing remainder.
    const { codes: len10 } = generateRecoveryCodes(2, { length: 10 })
    for (const code of len10) {
      expect(code).toMatch(
        /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{2}$/,
      )
      expect(normalizeRecoveryCode(code)).toHaveLength(10)
    }

    // Values below minimum 8 are clamped to 8 (XXXX-XXXX).
    const { codes: clamped } = generateRecoveryCodes(2, { length: 4 })
    for (const code of clamped) {
      expect(code).toMatch(
        /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/,
      )
      expect(normalizeRecoveryCode(code)).toHaveLength(8)
    }

    // Global hook recoveryCodeLength applies when per-call length is omitted.
    configureUserResource({ recoveryCodeLength: 16 })
    const { codes: hookLen } = generateRecoveryCodes(2)
    for (const code of hookLen) {
      expect(code).toMatch(
        /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){3}$/,
      )
      expect(normalizeRecoveryCode(code)).toHaveLength(16)
    }
  })
})

describe('recoveryCodes — keyed HMAC-SHA256 and secret precedence', () => {
  it('resolves HMAC secret in order: explicitSecret > hooks.recoveryCodeSecret > TWO_FACTOR_RECOVERY_SECRET > JWT_SECRET', () => {
    expect(resolveRecoveryCodeSecret()).toBeUndefined()

    process.env.JWT_SECRET = 'jwt-secret'
    expect(resolveRecoveryCodeSecret()).toBe('jwt-secret')

    // Empty TWO_FACTOR_RECOVERY_SECRET falls through to JWT_SECRET.
    process.env.TWO_FACTOR_RECOVERY_SECRET = ''
    expect(resolveRecoveryCodeSecret()).toBe('jwt-secret')

    process.env.TWO_FACTOR_RECOVERY_SECRET = 'env-recovery-secret'
    expect(resolveRecoveryCodeSecret()).toBe('env-recovery-secret')

    configureUserResource({ recoveryCodeSecret: 'hook-secret' })
    expect(resolveRecoveryCodeSecret()).toBe('hook-secret')

    expect(resolveRecoveryCodeSecret('explicit-secret')).toBe('explicit-secret')
  })

  it('stores hmac-v1:<saltHex>:<hmacHex> hashes when a secret is available and rejects wrong or missing secrets', () => {
    const secret = 'super-strong-recovery-hmac-key'
    const { codes, hashes } = generateRecoveryCodes(3, { secret })

    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i]!
      const stored = hashes[i]!
      expect(stored.startsWith(RECOVERY_CODE_HMAC_PREFIX)).toBe(true)
      expect(stored).toMatch(/^hmac-v1:[0-9a-f]{32}:[0-9a-f]{64}$/)

      const [, saltHex, hmacHex] = stored.split(':')
      const expectedHmac = crypto
        .createHmac('sha256', secret)
        .update(`${saltHex}:${normalizeRecoveryCode(code)}`)
        .digest('hex')
      expect(hmacHex).toBe(expectedHmac)
    }

    // Wrong secret fails verification.
    const wrongSecret = matchAndRemoveRecoveryCode(codes[1]!, hashes, 'wrong-secret')
    expect(wrongSecret.matched).toBe(false)
    expect(wrongSecret.remaining).toEqual(hashes)

    // Missing secret fails verification for hmac-v1 hashes.
    const noSecret = matchAndRemoveRecoveryCode(codes[1]!, hashes)
    expect(noSecret.matched).toBe(false)
    expect(noSecret.remaining).toEqual(hashes)

    // Correct secret succeeds (case-, space-, and hyphen-insensitively) and removes only that entry.
    const variant = `  ${codes[1]!.toLowerCase().replaceAll('-', ' ')}  `
    const ok = matchAndRemoveRecoveryCode(variant, hashes, secret)
    expect(ok.matched).toBe(true)
    expect(ok.remaining).toEqual([hashes[0], hashes[2]])
  })

  it('uses TWO_FACTOR_RECOVERY_SECRET and JWT_SECRET env vars automatically for HMAC hashing and verification', () => {
    process.env.JWT_SECRET = 'jwt-fallback-secret'
    const fromJwt = generateRecoveryCodes(2)
    expect(fromJwt.hashes[0]).toMatch(/^hmac-v1:[0-9a-f]{32}:[0-9a-f]{64}$/)
    expect(matchAndRemoveRecoveryCode(fromJwt.codes[0]!, fromJwt.hashes).matched).toBe(true)

    // Switching to TWO_FACTOR_RECOVERY_SECRET takes priority over JWT_SECRET.
    process.env.TWO_FACTOR_RECOVERY_SECRET = 'dedicated-recovery-secret'
    const fromEnv = generateRecoveryCodes(2)
    expect(fromEnv.hashes[0]).toMatch(/^hmac-v1:[0-9a-f]{32}:[0-9a-f]{64}$/)
    expect(matchAndRemoveRecoveryCode(fromEnv.codes[0]!, fromEnv.hashes).matched).toBe(true)
    // Hashes keyed with JWT_SECRET do NOT validate when TWO_FACTOR_RECOVERY_SECRET overrides it.
    expect(matchAndRemoveRecoveryCode(fromJwt.codes[0]!, fromJwt.hashes).matched).toBe(false)
  })
})

describe('recoveryCodes — legacy <saltHex>:<sha256Hex> backward compatibility', () => {
  it('verifies legacy 8-char XXXX-XXXX salted SHA-256 hashes even when HMAC secret is enabled', () => {
    const legacyCode = 'AB23-CD45'
    const saltHex = crypto.randomBytes(16).toString('hex')
    const legacyDigest = crypto
      .createHash('sha256')
      .update(`${saltHex}:${normalizeRecoveryCode(legacyCode)}`)
      .digest('hex')
    const legacyHash = `${saltHex}:${legacyDigest}`

    // Configure an active HMAC secret and mix a new hmac-v1 hash beside the legacy hash.
    process.env.TWO_FACTOR_RECOVERY_SECRET = 'active-hmac-secret'
    const newCode = '2345-6789-ABCD-EFGH-JKMN'
    const newHmacHash = hashRecoveryCode(newCode)
    expect(newHmacHash).toMatch(/^hmac-v1:[0-9a-f]{32}:[0-9a-f]{64}$/)

    const mixedHashes = [legacyHash, newHmacHash]

    // Legacy 8-char code matches and removes only the legacy hash.
    const matchLegacy = matchAndRemoveRecoveryCode('ab23 cd45', mixedHashes)
    expect(matchLegacy.matched).toBe(true)
    expect(matchLegacy.remaining).toEqual([newHmacHash])

    // Remaining new hmac-v1 code still matches cleanly.
    const matchNew = matchAndRemoveRecoveryCode(newCode, matchLegacy.remaining)
    expect(matchNew.matched).toBe(true)
    expect(matchNew.remaining).toEqual([])
  })

  it('ignores malformed and unknown versioned hash entries without crashing or matching', () => {
    process.env.TWO_FACTOR_RECOVERY_SECRET = 'active-hmac-secret'
    const valid = hashRecoveryCode('2345-6789-ABCD-EFGH-JKMN')
    const hashes = ['', 'no-colon', ':missing-salt', 'missing-digest:', 'hmac-v2:aa:bb', valid]

    const result = matchAndRemoveRecoveryCode('2345-6789-ABCD-EFGH-JKMN', hashes)
    expect(result.matched).toBe(true)
    expect(result.remaining).toHaveLength(5)
    expect(result.remaining).not.toContain(valid)
  })
})
