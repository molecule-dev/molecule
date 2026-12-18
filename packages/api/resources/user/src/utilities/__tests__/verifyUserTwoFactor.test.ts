/**
 * Unit tests for the standalone `verifyUserTwoFactor` helper:
 * - TOTP verification & atomic `lastTwoFactorTimeStep` replay protection
 * - Single-use recovery code verification & consumption (HMAC-v1 + legacy salted SHA-256)
 * - Shared `twoFactorGuessLimit` throttling, reset on success, refund on infra error
 * - `not_found`, `not_enabled` (`requireEnabled` false vs true), `missing_code`, `unavailable`
 * - `withUserTransactionLock` standalone locking (`pg_advisory_xact_lock` + `hooks.acquireUserLock`)
 *   and active-transaction participation without AB-BA mutex deadlocks
 */

import crypto from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockGet,
  mockGetAnalytics,
  mockTrack,
  mockGetLogger,
  mockFindById,
  mockUpdateMany,
  mockHasPool,
  mockGetPool,
  mockWithTransaction,
  mockGetActiveTransaction,
  mockTwoFactorVerify,
} = vi.hoisted(() => {
  const track = vi.fn(() => ({ catch: vi.fn() }))
  return {
    mockGet: vi.fn(),
    mockTrack: track,
    mockGetAnalytics: vi.fn(() => ({ track })),
    mockGetLogger: vi.fn(() => ({
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    })),
    mockFindById: vi.fn(),
    mockUpdateMany: vi.fn(),
    mockHasPool: vi.fn(() => false),
    mockGetPool: vi.fn(),
    mockWithTransaction: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => fn()),
    mockGetActiveTransaction: vi.fn(),
    mockTwoFactorVerify: vi.fn(),
  }
})

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get: mockGet,
  getAnalytics: mockGetAnalytics,
  getLogger: mockGetLogger,
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findById: mockFindById,
  updateMany: mockUpdateMany,
  hasPool: mockHasPool,
  getPool: mockGetPool,
  withTransaction: mockWithTransaction,
  getActiveTransaction: mockGetActiveTransaction,
}))

vi.mock('@molecule/api-two-factor', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  verify: mockTwoFactorVerify,
}))

import { resetUserResourceHooks } from '../../hooks.js'
import * as rootIndex from '../../index.js'
import { generateRecoveryCodes, normalizeRecoveryCode } from '../recoveryCodes.js'
import { TWO_FACTOR_SECRET_ENC_PREFIX } from '../secretCrypto.js'
import { checkSecurityLimit, resetSecurityLimitsForTests } from '../securityLimits.js'
import { withUserLock } from '../userLock.js'
import { verifyUserTwoFactor } from '../verifyUserTwoFactor.js'

const USER_ID = 'user-verify-2fa'
const savedRecoverySecret = process.env.TWO_FACTOR_RECOVERY_SECRET
const savedJwtSecret = process.env.JWT_SECRET

beforeEach(() => {
  vi.resetAllMocks()
  delete process.env.TWO_FACTOR_RECOVERY_SECRET
  delete process.env.JWT_SECRET
  mockTrack.mockImplementation(() => ({ catch: vi.fn() }))
  mockGetAnalytics.mockReturnValue({ track: mockTrack })
  mockGetLogger.mockReturnValue({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  })
  resetUserResourceHooks()
  resetSecurityLimitsForTests()
  mockGet.mockReturnValue(undefined)
  mockHasPool.mockReturnValue(false)
  mockGetActiveTransaction.mockReturnValue(undefined)
  mockWithTransaction.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> => fn())
})

afterEach(() => {
  if (savedRecoverySecret === undefined) delete process.env.TWO_FACTOR_RECOVERY_SECRET
  else process.env.TWO_FACTOR_RECOVERY_SECRET = savedRecoverySecret
  if (savedJwtSecret === undefined) delete process.env.JWT_SECRET
  else process.env.JWT_SECRET = savedJwtSecret
  resetUserResourceHooks()
  resetSecurityLimitsForTests()
  vi.restoreAllMocks()
})

describe('verifyUserTwoFactor', () => {
  it('is exported from both package root and utilities namespace', () => {
    expect(rootIndex.verifyUserTwoFactor).toBe(verifyUserTwoFactor)
    expect(rootIndex.utilities.verifyUserTwoFactor).toBe(verifyUserTwoFactor)
  })

  it('returns not_found when user does not exist and handles requireEnabled when 2FA is disabled', async () => {
    mockFindById.mockResolvedValueOnce(null)
    expect(await verifyUserTwoFactor(USER_ID, { token: '123456' })).toEqual({
      verified: false,
      reason: 'not_found',
    })

    mockFindById.mockResolvedValue({ id: USER_ID, twoFactorEnabled: false })
    expect(await verifyUserTwoFactor(USER_ID, {})).toEqual({
      verified: true,
      method: 'not_enabled',
    })
    expect(await verifyUserTwoFactor(USER_ID, {}, { requireEnabled: true })).toEqual({
      verified: false,
      reason: 'not_enabled',
    })
  })

  it('returns missing_code without burning a guess attempt when no candidate code is provided', async () => {
    mockFindById.mockImplementation(async (table: string) =>
      table === 'usersSecrets'
        ? { id: USER_ID, twoFactorSecret: 'SECRET' }
        : { id: USER_ID, twoFactorEnabled: true },
    )

    for (let i = 0; i < 10; i += 1) {
      const res = await verifyUserTwoFactor(USER_ID, { token: '   ' })
      expect(res).toEqual({ verified: false, reason: 'missing_code' })
    }

    const quota = await checkSecurityLimit(`sec:2fa:guess:${USER_ID}`, {
      max: 5,
      windowSeconds: 900,
    })
    expect(quota.remaining).toBe(5)
  })

  it('verifies TOTP via bonded two-factor provider, decrypts secret, and enforces atomic replay protection', async () => {
    const encBond = {
      encrypt: vi.fn(),
      decrypt: vi.fn(async (cipher: string, aad?: string) => {
        expect(aad).toBe(`user-2fa:${USER_ID}`)
        return cipher.replace('enc:', '')
      }),
    }
    const bondedTwoFactor = {
      verify: vi.fn(async () => ({ valid: true, timeStep: 901 })),
    }
    mockGet.mockImplementation((cat: string) => {
      if (cat === 'encryption') return encBond
      if (cat === 'two-factor') return bondedTwoFactor
      return undefined
    })
    mockFindById.mockImplementation(async (table: string) =>
      table === 'usersSecrets'
        ? {
            id: USER_ID,
            twoFactorSecret: `${TWO_FACTOR_SECRET_ENC_PREFIX}enc:PLAIN-BASE32`,
            lastTwoFactorTimeStep: 900,
          }
        : { id: USER_ID, twoFactorEnabled: true },
    )
    mockUpdateMany.mockResolvedValueOnce({ data: null, affected: 1 })

    const ok = await verifyUserTwoFactor(USER_ID, { twoFactorCode: '123456' })
    expect(ok).toEqual({ verified: true, method: 'totp' })
    expect(bondedTwoFactor.verify).toHaveBeenCalledWith({
      secret: 'PLAIN-BASE32',
      token: '123456',
      afterTimeStep: 900,
    })
    expect(mockUpdateMany).toHaveBeenCalledWith(
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: USER_ID },
        { field: 'lastTwoFactorTimeStep', operator: '<', value: 901 },
      ],
      { lastTwoFactorTimeStep: 901 },
    )

    // Concurrent replay (WHERE-guarded update affects 0 rows) is rejected as invalid_code.
    mockUpdateMany.mockResolvedValueOnce({ data: null, affected: 0 })
    const replay = await verifyUserTwoFactor(USER_ID, { twoFactorToken: '123456' })
    expect(replay).toEqual({ verified: false, reason: 'invalid_code' })
  })

  it('consumes single-use HMAC-v1 and legacy salted SHA-256 recovery codes atomically and reports remainingRecoveryCodes', async () => {
    const hmacSecret = 'verify-helper-secret'
    const { codes, hashes } = generateRecoveryCodes(2, { secret: hmacSecret })

    const legacyCode = 'AB23-CD45'
    const legacySalt = crypto.randomBytes(16).toString('hex')
    const legacyHash = `${legacySalt}:${crypto
      .createHash('sha256')
      .update(`${legacySalt}:${normalizeRecoveryCode(legacyCode)}`)
      .digest('hex')}`

    let storedJson = JSON.stringify([hashes[0], hashes[1], legacyHash])

    mockFindById.mockImplementation(async (table: string) =>
      table === 'usersSecrets'
        ? {
            id: USER_ID,
            twoFactorSecret: 'ACTIVE-SECRET',
            twoFactorRecoveryCodes: storedJson,
          }
        : { id: USER_ID, twoFactorEnabled: true },
    )
    mockTwoFactorVerify.mockResolvedValue({ valid: false })
    mockUpdateMany.mockImplementation(
      async (
        _table: string,
        where: Array<{ field: string; value?: unknown }>,
        patch: Record<string, unknown>,
      ) => {
        const expected = where.find((w) => w.field === 'twoFactorRecoveryCodes')?.value
        if (expected !== storedJson) return { data: null, affected: 0 }
        storedJson = String(patch.twoFactorRecoveryCodes)
        return { data: null, affected: 1 }
      },
    )

    // Wrong secret rejects hmac-v1 code.
    const wrongSecret = await verifyUserTwoFactor(
      USER_ID,
      { recoveryCode: codes[0] },
      { hooks: { recoveryCodeSecret: 'wrong-secret' } },
    )
    expect(wrongSecret).toEqual({ verified: false, reason: 'invalid_code' })

    // Matching secret consumes hmac-v1 code and returns remainingRecoveryCodes: 2.
    const okHmac = await verifyUserTwoFactor(
      USER_ID,
      { recoveryCode: codes[0] },
      { hooks: { recoveryCodeSecret: hmacSecret } },
    )
    expect(okHmac).toEqual({ verified: true, method: 'recovery', remainingRecoveryCodes: 2 })

    // Replaying the consumed hmac-v1 code fails.
    const replayHmac = await verifyUserTwoFactor(
      USER_ID,
      { recoveryCode: codes[0] },
      { hooks: { recoveryCodeSecret: hmacSecret } },
    )
    expect(replayHmac).toEqual({ verified: false, reason: 'invalid_code' })

    // Legacy 8-char <saltHex>:<sha256Hex> code still succeeds alongside active HMAC secret.
    const okLegacy = await verifyUserTwoFactor(
      USER_ID,
      { token: 'ab23 cd45' },
      { hooks: { recoveryCodeSecret: hmacSecret } },
    )
    expect(okLegacy).toEqual({ verified: true, method: 'recovery', remainingRecoveryCodes: 1 })
    expect(JSON.parse(storedJson)).toEqual([hashes[1]])
  })

  it('enforces twoFactorGuessLimit lockout with retryAfter, resets on success, and refunds on verifier error', async () => {
    mockFindById.mockImplementation(async (table: string) =>
      table === 'usersSecrets'
        ? { id: USER_ID, twoFactorSecret: 'ACTIVE-SECRET' }
        : { id: USER_ID, twoFactorEnabled: true },
    )
    mockTwoFactorVerify.mockResolvedValue({ valid: false })

    const hooks = { twoFactorGuessLimit: { max: 2, windowSeconds: 600 } }
    expect(await verifyUserTwoFactor(USER_ID, { token: '000000' }, { hooks })).toEqual({
      verified: false,
      reason: 'invalid_code',
    })
    expect(await verifyUserTwoFactor(USER_ID, { token: '111111' }, { hooks })).toEqual({
      verified: false,
      reason: 'invalid_code',
    })

    // 3rd attempt is rate-limited even if the code were valid.
    mockTwoFactorVerify.mockResolvedValueOnce({ valid: true, timeStep: 10 })
    const limited = await verifyUserTwoFactor(USER_ID, { token: '222222' }, { hooks })
    expect(limited.verified).toBe(false)
    if (!limited.verified) {
      expect(limited.reason).toBe('rate_limited')
      expect(limited.retryAfter).toBeGreaterThan(0)
    }

    // Infra error refunds the consumed guess slot and returns unavailable.
    resetSecurityLimitsForTests()
    mockTwoFactorVerify.mockReset()
    mockTwoFactorVerify.mockRejectedValueOnce(new Error('KMS down'))
    expect(await verifyUserTwoFactor(USER_ID, { token: '333333' }, { hooks })).toEqual({
      verified: false,
      reason: 'unavailable',
    })
    const quotaAfterErr = await checkSecurityLimit(
      `sec:2fa:guess:${USER_ID}`,
      hooks.twoFactorGuessLimit,
    )
    expect(quotaAfterErr.remaining).toBe(2)

    // Valid code resets previously failed attempts.
    mockTwoFactorVerify.mockResolvedValueOnce({ valid: false })
    await verifyUserTwoFactor(USER_ID, { token: '000000' }, { hooks })
    mockTwoFactorVerify.mockResolvedValueOnce({ valid: true, timeStep: 11 })
    mockUpdateMany.mockResolvedValueOnce({ data: null, affected: 1 })
    expect(await verifyUserTwoFactor(USER_ID, { token: '654321' }, { hooks })).toEqual({
      verified: true,
      method: 'totp',
    })
    const quotaAfterSuccess = await checkSecurityLimit(
      `sec:2fa:guess:${USER_ID}`,
      hooks.twoFactorGuessLimit,
    )
    expect(quotaAfterSuccess.remaining).toBe(2)
  })

  it('acquires transaction lock + acquireUserLock when standalone, and skips in-process mutex inside an active outer transaction', async () => {
    const events: string[] = []
    const txQuery = vi.fn(async (sql: string) => {
      if (sql.includes('pg_advisory_xact_lock')) events.push('tx:advisory_lock')
      return { rows: [] }
    })
    const pgPool = { transaction: vi.fn() }
    let activeTx: { query: typeof txQuery } | undefined
    mockHasPool.mockReturnValue(true)
    mockGetPool.mockReturnValue(pgPool)
    mockGetActiveTransaction.mockImplementation(() => activeTx)
    mockWithTransaction.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> => {
      events.push('tx:begin')
      activeTx = { query: txQuery }
      try {
        const result = await fn()
        events.push('tx:commit')
        return result
      } finally {
        activeTx = undefined
      }
    })

    const acquireUserLock = vi.fn(async (uid: string) => {
      events.push(`hook:acquireUserLock:${uid}`)
    })

    mockFindById.mockImplementation(async (table: string) =>
      table === 'customUsersSecrets'
        ? { id: USER_ID, twoFactorSecret: 'ACTIVE-SECRET' }
        : { id: USER_ID, twoFactorEnabled: true },
    )
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 77 })
    mockUpdateMany.mockResolvedValue({ data: null, affected: 1 })

    // 1. Standalone: opens tx, acquires advisory lock, runs acquireUserLock, verifies TOTP.
    const standalone = await verifyUserTwoFactor(
      USER_ID,
      { token: '123456' },
      { tableName: 'customUsers', hooks: { acquireUserLock } },
    )
    expect(standalone).toEqual({ verified: true, method: 'totp' })
    expect(events).toEqual([
      'tx:begin',
      'tx:advisory_lock',
      `hook:acquireUserLock:${USER_ID}`,
      'tx:commit',
    ])

    // 2. Active outer tx while another caller holds in-process withUserLock(USER_ID): must NOT deadlock!
    let releaseHolder!: () => void
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve
    })
    let signalHolderEntered!: () => void
    const holderEntered = new Promise<void>((resolve) => {
      signalHolderEntered = resolve
    })

    const holder = withUserLock(USER_ID, async () => {
      signalHolderEntered()
      await holderGate
    })
    await holderEntered

    mockWithTransaction.mockClear()
    acquireUserLock.mockClear()
    activeTx = { query: txQuery }

    const startedAt = Date.now()
    const inOuterTx = await verifyUserTwoFactor(
      USER_ID,
      { token: '123456' },
      { tableName: 'customUsers', hooks: { acquireUserLock } },
    )
    const elapsedMs = Date.now() - startedAt
    activeTx = undefined
    releaseHolder()
    await holder

    expect(inOuterTx).toEqual({ verified: true, method: 'totp' })
    expect(elapsedMs).toBeLessThan(100)
    expect(mockWithTransaction).not.toHaveBeenCalled()
    expect(acquireUserLock).not.toHaveBeenCalled()
  })
})
