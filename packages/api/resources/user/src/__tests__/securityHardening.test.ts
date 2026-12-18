/**
 * Regression suite covering all 15 security and extensibility hardening guarantees
 * in `@molecule/api-resource-user`:
 *
 * 1. Global & per-resource hooks (`configureUserResource`, `HandlerResource.hooks`)
 * 2. Password policy validation (`validatePassword`) in `create`, `updatePassword`, `resetPassword`
 * 3. `forgotPassword` `identifier` + `lookupResetAccounts` + `buildResetLink` + `buildResetEmail` (multi-account)
 * 4. `forgotPassword` per-account (3/hr) and per-recipient (5/hr) silent caps
 * 5. `forgotPassword` non-blocking `sendMail` dispatch (no SMTP response-time oracle)
 * 6. `resetPassword` 2FA gate before token consume (403 `twoFactorRequired`, TOTP & single-use recovery code)
 * 7. `resetPassword` always clears `pendingTwoFactorSecret: null`
 * 8. `resetPassword` per-user transaction lock + post-commit cache invalidation & `onSessionsRevoked`
 * 9. `verifyTwoFactor` current-password gate on `setup`, `disable`, `regenerate` (OAuth-only bypass)
 * 10. `verifyTwoFactor` / `logIn` / `resetPassword` at-rest TOTP encryption (`enc:v1:` + AAD)
 * 11. Single-use recovery codes across `enable`, `logIn`, `resetPassword`, `disable`, `regenerate` + missing-column fallback
 * 12. `verifyTwoFactor(disable)` revokes other device sessions and fires `onSessionsRevoked` post-commit
 * 13. `logIn` serialization with `resetPassword` and `verifyTwoFactor(enable)` via `withUserLock`
 * 14. Shared per-user 2FA guess limiter (429 after 5 failed attempts; cleared on success)
 * 15. `onSessionsRevoked` across all 4 revocation flows with `delete*ReturningIds` and error isolation
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockGet,
  mockGetAnalytics,
  mockTrack,
  mockGetLogger,
  mockFindById,
  mockFindOne,
  mockUpdateById,
  mockUpdateMany,
  mockDeleteById,
  mockStoreCreate,
  mockResourceCreate,
  mockT,
  mockCompare,
  mockHash,
  mockSign,
  mockGetConfig,
  mockTwoFactorVerify,
  mockTwoFactorGenerateSecret,
  mockTwoFactorGetUrls,
  mockHasPool,
  mockGetPool,
  mockWithTransaction,
  mockGetActiveTransaction,
} = vi.hoisted(() => {
  const track = vi.fn<(event?: { name?: string }) => { catch: ReturnType<typeof vi.fn> }>(() => ({
    catch: vi.fn(),
  }))
  return {
    mockGet: vi.fn(),
    mockTrack: track,
    mockGetAnalytics: vi.fn(() => ({
      track,
      identify: vi.fn(() => ({ catch: vi.fn() })),
    })),
    mockGetLogger: vi.fn(() => ({
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    })),
    mockFindById: vi.fn(),
    mockFindOne: vi.fn(),
    mockUpdateById: vi.fn(),
    mockUpdateMany: vi.fn(),
    mockDeleteById: vi.fn(),
    mockStoreCreate: vi.fn(),
    mockResourceCreate: vi.fn(),
    mockT: vi.fn(
      (key: string, _vals?: unknown, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
    ),
    mockCompare: vi.fn(),
    mockHash: vi.fn(),
    mockSign: vi.fn(() => 'mock-jwt-token'),
    mockGetConfig: vi.fn((key: string, fallback?: string) => {
      if (key === 'SITE_ORIGIN') return 'https://app.example.com'
      if (key === 'APP_NAME') return 'TestApp'
      return fallback
    }),
    mockTwoFactorVerify: vi.fn(),
    mockTwoFactorGenerateSecret: vi.fn(() => 'PLAIN-NEW-SECRET'),
    mockTwoFactorGetUrls: vi.fn(async () => ({
      keyUrl: 'otpauth://totp/TestApp:alice?secret=PLAIN-NEW-SECRET',
      QRImageUrl: 'data:image/png;base64,QR',
    })),
    mockHasPool: vi.fn(() => false),
    mockGetPool: vi.fn(),
    mockWithTransaction: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => fn()),
    mockGetActiveTransaction: vi.fn(),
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
  findOne: mockFindOne,
  updateById: mockUpdateById,
  updateMany: mockUpdateMany,
  deleteById: mockDeleteById,
  create: mockStoreCreate,
  hasPool: mockHasPool,
  getPool: mockGetPool,
  withTransaction: mockWithTransaction,
  getActiveTransaction: mockGetActiveTransaction,
}))

vi.mock('@molecule/api-two-factor', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  verify: mockTwoFactorVerify,
  generateSecret: mockTwoFactorGenerateSecret,
  getUrls: mockTwoFactorGetUrls,
}))

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: mockT,
}))

vi.mock('@molecule/api-password', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  compare: mockCompare,
  hash: mockHash,
}))

vi.mock('@molecule/api-resource', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: vi.fn(() => mockResourceCreate),
}))

vi.mock('@molecule/api-jwt/session.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sign: mockSign,
  signSync: mockSign,
  decode: vi.fn(),
  verify: vi.fn(),
}))

vi.mock('@molecule/api-config', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get: mockGetConfig,
}))

import crypto from 'node:crypto'

import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import * as authorization from '../authorization.js'
import { create } from '../handlers/create.js'
import { del } from '../handlers/del.js'
import { forgotPassword } from '../handlers/forgotPassword.js'
import { logIn } from '../handlers/logIn.js'
import { resetPassword } from '../handlers/resetPassword.js'
import { updatePassword } from '../handlers/updatePassword.js'
import { verifyTwoFactor } from '../handlers/verifyTwoFactor.js'
import {
  configureUserResource,
  DEFAULT_FORGOT_PASSWORD_GLOBAL_LIMIT,
  DEFAULT_FORGOT_PASSWORD_PER_RECIPIENT_DAILY_LIMIT,
  DEFAULT_RECOVERY_CODE_LENGTH,
  getUserResourceHooks,
  type ResetEmailParams,
  type ResetLinkParams,
  resetUserResourceHooks,
} from '../hooks.js'
import * as rootIndex from '../index.js'
import { propsSchema } from '../schema.js'
import { hashResetToken } from '../utilities/hashResetToken.js'
import {
  generateRecoveryCodes,
  normalizeRecoveryCode,
  RECOVERY_CODE_HMAC_PREFIX,
} from '../utilities/recoveryCodes.js'
import { TWO_FACTOR_SECRET_ENC_PREFIX } from '../utilities/secretCrypto.js'
import { checkSecurityLimit, resetSecurityLimitsForTests } from '../utilities/securityLimits.js'

const baseResource = { name: 'User', tableName: 'users', schema: propsSchema }

function makeReq(overrides: Record<string, unknown> = {}): MoleculeRequest {
  return {
    body: {},
    params: {},
    query: {},
    headers: {},
    cookies: {},
    ...overrides,
  } as MoleculeRequest
}

function makeRes(deviceId?: string): MoleculeResponse {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    send: vi.fn(),
    end: vi.fn(),
    set: vi.fn(),
    setHeader: vi.fn(),
    removeHeader: vi.fn(),
    cookie: vi.fn(),
    clearCookie: vi.fn(),
    write: vi.fn(),
    locals: deviceId ? { session: { userId: 'u1', deviceId } } : {},
  } as unknown as MoleculeResponse
}

/** Deterministic mock encryption bond binding ciphertext to AAD context. */
function makeMockEncryptionBond() {
  return {
    encrypt: vi.fn(async (plain: string, ctx?: string) => `aes(${plain}|${ctx ?? ''})`),
    decrypt: vi.fn(async (cipher: string, ctx?: string) => {
      const m = /^aes\((.+)\|(.+)\)$/.exec(cipher)
      if (!m || m[2] !== ctx) throw new Error('encryption AAD mismatch')
      return m[1]!
    }),
  }
}

const savedRecoverySecret = process.env.TWO_FACTOR_RECOVERY_SECRET
const savedJwtSecret = process.env.JWT_SECRET

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.TWO_FACTOR_RECOVERY_SECRET
  delete process.env.JWT_SECRET
  mockTrack.mockImplementation(() => ({ catch: vi.fn() }))
  resetUserResourceHooks()
  resetSecurityLimitsForTests()
  mockHasPool.mockReturnValue(false)
  mockGetActiveTransaction.mockReturnValue(undefined)
  mockWithTransaction.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> => fn())
  mockCompare.mockResolvedValue(false)
  mockHash.mockResolvedValue('hashed-pw')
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

// ============================================================================
// 1. Hooks configuration & validatePassword across create / updatePassword / resetPassword
// ============================================================================

describe('hooks & validatePassword policy', () => {
  it('merges global hooks with configureUserResource and resets cleanly', () => {
    const fn = vi.fn()
    configureUserResource({ validatePassword: fn, recoveryCodeCount: 8 })
    expect(getUserResourceHooks().validatePassword).toBe(fn)
    expect(getUserResourceHooks().recoveryCodeCount).toBe(8)

    resetUserResourceHooks()
    expect(getUserResourceHooks()).toEqual({})
  })

  it('exports daily recipient and global forgotPassword default limits from hooks and package index', () => {
    expect(DEFAULT_FORGOT_PASSWORD_PER_RECIPIENT_DAILY_LIMIT).toEqual({
      max: 10,
      windowSeconds: 86400,
    })
    expect(DEFAULT_FORGOT_PASSWORD_GLOBAL_LIMIT).toEqual({
      max: 300,
      windowSeconds: 3600,
    })
    expect(rootIndex.DEFAULT_FORGOT_PASSWORD_PER_RECIPIENT_DAILY_LIMIT).toEqual(
      DEFAULT_FORGOT_PASSWORD_PER_RECIPIENT_DAILY_LIMIT,
    )
    expect(rootIndex.DEFAULT_FORGOT_PASSWORD_GLOBAL_LIMIT).toEqual(
      DEFAULT_FORGOT_PASSWORD_GLOBAL_LIMIT,
    )
  })

  it('enforces validatePassword in create, updatePassword, and resetPassword (with custom and default errorKey)', async () => {
    const validatePassword = vi.fn(async (pw: string, ctx: { action: string }) => {
      if (pw === 'weakpassword') {
        return { valid: false }
      }
      if (pw === 'bannedpassword') {
        return {
          valid: false,
          error: `Blocked on ${ctx.action}`,
          errorKey: 'custom.passwordBlocked',
        }
      }
      return { valid: true }
    })
    configureUserResource({ validatePassword })

    // create — default errorKey
    const createRes = await create(baseResource)(
      makeReq({
        body: { username: 'alice', email: 'alice@example.com', password: 'weakpassword' },
      }),
      makeRes(),
    )
    expect(createRes?.statusCode).toBe(400)
    expect(createRes?.body).toMatchObject({ errorKey: 'user.error.passwordPolicy' })
    expect(validatePassword).toHaveBeenCalledWith(
      'weakpassword',
      expect.objectContaining({
        action: 'create',
        user: expect.objectContaining({ username: 'alice', email: 'alice@example.com' }),
      }),
    )
    expect(mockHash).not.toHaveBeenCalled()

    // updatePassword — custom errorKey
    const updateRes = await updatePassword(baseResource)(
      makeReq({
        params: { id: 'u1' },
        body: { currentPassword: 'oldPassword1', newPassword: 'bannedpassword' },
      }),
    )
    expect(updateRes.statusCode).toBe(400)
    expect(updateRes.body).toEqual({
      error: 'Blocked on update',
      errorKey: 'custom.passwordBlocked',
    })
    expect(mockFindById).not.toHaveBeenCalled()

    // resetPassword — rejects weak password BEFORE looking up or consuming token
    const resetRes = await resetPassword(baseResource)(
      makeReq({ body: { token: 'raw-token', password: 'weakpassword' } }),
    )
    expect(resetRes.statusCode).toBe(400)
    expect(resetRes.body).toMatchObject({ errorKey: 'user.error.passwordPolicy' })
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it('allows per-resource HandlerResource.hooks to override global hooks', async () => {
    configureUserResource({
      validatePassword: () => ({ valid: false, errorKey: 'global.fail' }),
    })
    const handler = resetPassword({
      ...baseResource,
      hooks: {
        validatePassword: () => ({ valid: false, errorKey: 'resource.fail' }),
      },
    })

    const res = await handler(makeReq({ body: { token: 'tok', password: 'validlength1' } }))
    expect(res.statusCode).toBe(400)
    expect(res.body).toMatchObject({ errorKey: 'resource.fail' })
  })
})

// ============================================================================
// 2. forgotPassword: non-blocking sendMail, caps, identifier & multi-account hooks
// ============================================================================

describe('forgotPassword hardening & hooks', () => {
  it('resolves 200 BEFORE a pending sendMail promise settles (eliminates SMTP timing oracle)', async () => {
    let resolveSendMail!: () => void
    let mailSettled = false
    const sendMail = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSendMail = () => {
            mailSettled = true
            resolve()
          }
        }),
    )
    mockGet.mockImplementation((cat: string) => (cat === 'email' ? { sendMail } : undefined))
    mockFindOne.mockResolvedValue({ id: 'u1', email: 'alice@example.com' })
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const res = await forgotPassword(baseResource)(
      makeReq({ body: { email: 'alice@example.com' } }),
    )

    expect(res).toEqual({ statusCode: 200, body: { success: true } })
    expect(sendMail).toHaveBeenCalledTimes(1)
    expect(mailSettled).toBe(false)

    resolveSendMail()
  })

  it('catches async sendMail rejections without throwing or masking 200', async () => {
    const sendMail = vi.fn(() => Promise.reject(new Error('SMTP 550')))
    mockGet.mockImplementation((cat: string) => (cat === 'email' ? { sendMail } : undefined))
    mockFindOne.mockResolvedValue({ id: 'u1', email: 'alice@example.com' })
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const res = await forgotPassword(baseResource)(
      makeReq({ body: { email: 'alice@example.com' } }),
    )
    await Promise.resolve()
    expect(res).toEqual({ statusCode: 200, body: { success: true } })
    expect(sendMail).toHaveBeenCalledTimes(1)
  })

  it('enforces default per-account (3/hr) and per-recipient (5/hr) caps silently with 200', async () => {
    const sendMail = vi.fn(async () => undefined)
    mockGet.mockImplementation((cat: string) => (cat === 'email' ? { sendMail } : undefined))
    mockUpdateById.mockResolvedValue({ affected: 1 })

    // Per-account cap: 3 allowed, 4th silently skipped (no token write, no sendMail)
    mockFindOne.mockResolvedValue({ id: 'acct-1', email: 'one@example.com' })
    const handler = forgotPassword(baseResource)

    for (let i = 0; i < 4; i += 1) {
      const r = await handler(makeReq({ body: { email: 'one@example.com' } }))
      expect(r).toEqual({ statusCode: 200, body: { success: true } })
    }
    expect(sendMail).toHaveBeenCalledTimes(3)
    expect(mockUpdateById).toHaveBeenCalledTimes(3)

    // Per-recipient cap across multiple accounts sharing one backup email: 5 allowed, 6th capped
    sendMail.mockClear()
    mockUpdateById.mockClear()
    let seq = 0
    configureUserResource({
      lookupResetAccounts: (identifier) => {
        seq += 1
        return {
          recipientEmail: 'shared-backup@example.com',
          accounts: [{ id: `acct-shared-${seq}`, username: identifier }],
        }
      },
    })

    for (let i = 0; i < 6; i += 1) {
      const r = await handler(makeReq({ body: { identifier: `user-${i}` } }))
      expect(r).toEqual({ statusCode: 200, body: { success: true } })
    }
    expect(sendMail).toHaveBeenCalledTimes(5)
    expect(mockUpdateById).toHaveBeenCalledTimes(5)
  })

  it('supports identifier, multi-account lookupResetAccounts, buildResetLink, and buildResetEmail', async () => {
    const sendMail = vi.fn<(message: { text: string }) => Promise<void>>(async () => undefined)
    mockGet.mockImplementation((cat: string) => (cat === 'email' ? { sendMail } : undefined))
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const lookupResetAccounts = vi.fn(async (identifier: string) => {
      if (identifier !== 'backup@example.com') return null
      return {
        recipientEmail: 'backup@example.com',
        accounts: [
          { id: 'u-a', username: 'alice', email: 'alice@mail.test' },
          { id: 'u-b', username: 'bob', email: 'bob@mail.test' },
        ],
      }
    })
    const buildResetLink = vi.fn(
      ({ token, user, origin }: ResetLinkParams) => `${origin}/recover/${user.username}#${token}`,
    )
    const buildResetEmail = vi.fn(({ entries, appName }: ResetEmailParams) => ({
      subject: `${appName}: reset ${entries.length} accounts`,
      text: entries.map((e) => `${e.user.username}=${e.resetUrl}`).join('\n'),
      html: entries.map((e) => `<a href="${e.resetUrl}">${e.user.username}</a>`).join(''),
      from: 'security@custom.example',
    }))

    const handler = forgotPassword({
      ...baseResource,
      hooks: { lookupResetAccounts, buildResetLink, buildResetEmail },
    })

    const res = await handler(makeReq({ body: { identifier: 'backup@example.com' } }))
    expect(res).toEqual({ statusCode: 200, body: { success: true } })
    expect(mockUpdateById).toHaveBeenCalledTimes(2)
    expect(mockUpdateById).toHaveBeenCalledWith(
      'usersSecrets',
      'u-a',
      expect.objectContaining({ passwordResetToken: expect.any(String) }),
    )
    expect(mockUpdateById).toHaveBeenCalledWith(
      'usersSecrets',
      'u-b',
      expect.objectContaining({ passwordResetToken: expect.any(String) }),
    )
    expect(buildResetLink).toHaveBeenCalledTimes(2)
    expect(buildResetEmail).toHaveBeenCalledTimes(1)
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'security@custom.example',
        to: 'backup@example.com',
        subject: 'TestApp: reset 2 accounts',
      }),
    )
    const sent = sendMail.mock.calls[0]![0]
    expect(sent.text).toContain('alice=https://app.example.com/recover/alice#')
    expect(sent.text).toContain('bob=https://app.example.com/recover/bob#')
  })

  it('enforces perRecipientDaily and global silent caps and refunds earlier slots on rejection', async () => {
    const sendMail = vi.fn(async () => undefined)
    mockGet.mockImplementation((cat: string) => (cat === 'email' ? { sendMail } : undefined))
    mockUpdateById.mockResolvedValue({ affected: 1 })

    // 1. perRecipientDaily cap rejects 3rd request silently AND refunds perRecipient slot
    let dailySeq = 0
    const dailyHandler = forgotPassword({
      ...baseResource,
      hooks: {
        forgotPasswordLimits: {
          perAccount: false,
          perRecipient: { max: 5, windowSeconds: 3600 },
          perRecipientDaily: { max: 2, windowSeconds: 86400 },
          global: { max: 10, windowSeconds: 3600 },
        },
        lookupResetAccounts: () => {
          dailySeq += 1
          return {
            recipientEmail: 'DailyCap@Example.com',
            accounts: [{ id: `acct-daily-${dailySeq}`, username: `u-${dailySeq}` }],
          }
        },
      },
    })

    for (let i = 0; i < 3; i += 1) {
      const res = await dailyHandler(makeReq({ body: { identifier: `u-${i}` } }))
      expect(res).toEqual({ statusCode: 200, body: { success: true } })
    }
    expect(sendMail).toHaveBeenCalledTimes(2)
    expect(mockUpdateById).toHaveBeenCalledTimes(2)

    // Recipient hourly slot must reflect only 2 consumed (3rd was refunded when daily cap rejected)
    const recipientAfterDailyCap = await checkSecurityLimit(
      'sec:forgot-password:recipient:dailycap@example.com',
      { max: 5, windowSeconds: 3600 },
    )
    expect(recipientAfterDailyCap.remaining).toBe(3)
    const globalAfterDailyCap = await checkSecurityLimit('sec:forgot-password:global', {
      max: 10,
      windowSeconds: 3600,
    })
    expect(globalAfterDailyCap.remaining).toBe(8)

    // 2. global cap rejects silently AND refunds BOTH perRecipient and perRecipientDaily slots
    resetSecurityLimitsForTests()
    sendMail.mockClear()
    mockUpdateById.mockClear()
    const globalHandler = forgotPassword({
      ...baseResource,
      hooks: {
        forgotPasswordLimits: {
          perAccount: false,
          perRecipient: { max: 3, windowSeconds: 3600 },
          perRecipientDaily: { max: 3, windowSeconds: 86400 },
          global: { max: 2, windowSeconds: 3600 },
        },
      },
    })

    mockFindOne
      .mockResolvedValueOnce({ id: 'g-1', email: 'g1@example.com' })
      .mockResolvedValueOnce({ id: 'g-2', email: 'g2@example.com' })
      .mockResolvedValueOnce({ id: 'g-3', email: 'g3@example.com' })

    expect(await globalHandler(makeReq({ body: { email: 'g1@example.com' } }))).toEqual({
      statusCode: 200,
      body: { success: true },
    })
    expect(await globalHandler(makeReq({ body: { email: 'g2@example.com' } }))).toEqual({
      statusCode: 200,
      body: { success: true },
    })
    // 3rd request hits global cap (max 2)
    expect(await globalHandler(makeReq({ body: { email: 'g3@example.com' } }))).toEqual({
      statusCode: 200,
      body: { success: true },
    })
    expect(sendMail).toHaveBeenCalledTimes(2)
    expect(mockUpdateById).toHaveBeenCalledTimes(2)

    // g3's hourly and daily recipient buckets must NOT have leaked quota
    const g3Hourly = await checkSecurityLimit('sec:forgot-password:recipient:g3@example.com', {
      max: 3,
      windowSeconds: 3600,
    })
    const g3Daily = await checkSecurityLimit('sec:forgot-password:recipient-daily:g3@example.com', {
      max: 3,
      windowSeconds: 86400,
    })
    expect(g3Hourly.remaining).toBe(3)
    expect(g3Daily.remaining).toBe(3)

    // 3. When perAccount rejects all accounts (allowedAccounts.length === 0), recipient, daily, AND global refund
    resetSecurityLimitsForTests()
    sendMail.mockClear()
    mockUpdateById.mockClear()
    const acctCapHandler = forgotPassword({
      ...baseResource,
      hooks: {
        forgotPasswordLimits: {
          perAccount: { max: 1, windowSeconds: 3600 },
          perRecipient: { max: 5, windowSeconds: 3600 },
          perRecipientDaily: { max: 5, windowSeconds: 86400 },
          global: { max: 5, windowSeconds: 3600 },
        },
      },
    })
    mockFindOne.mockResolvedValue({ id: 'acct-ref', email: 'refund@example.com' })

    expect(await acctCapHandler(makeReq({ body: { email: 'refund@example.com' } }))).toEqual({
      statusCode: 200,
      body: { success: true },
    })
    expect(await acctCapHandler(makeReq({ body: { email: 'refund@example.com' } }))).toEqual({
      statusCode: 200,
      body: { success: true },
    })
    expect(sendMail).toHaveBeenCalledTimes(1)

    expect(
      (
        await checkSecurityLimit('sec:forgot-password:recipient:refund@example.com', {
          max: 5,
          windowSeconds: 3600,
        })
      ).remaining,
    ).toBe(4)
    expect(
      (
        await checkSecurityLimit('sec:forgot-password:recipient-daily:refund@example.com', {
          max: 5,
          windowSeconds: 86400,
        })
      ).remaining,
    ).toBe(4)
    expect(
      (await checkSecurityLimit('sec:forgot-password:global', { max: 5, windowSeconds: 3600 }))
        .remaining,
    ).toBe(4)
  })
})

// ============================================================================
// 3. resetPassword: 2FA gate, guess limiter, recovery codes, tx lock, pending clear, onSessionsRevoked
// ============================================================================

describe('resetPassword hardening', () => {
  const USER_ID = 'u-reset-2fa'
  const RAW_TOKEN = 'valid-reset-token-xyz'
  const TOKEN_HASH = hashResetToken(RAW_TOKEN)
  const RECENT_AT = new Date(Date.now() - 60_000).toISOString()

  it('requires 2FA BEFORE consuming reset token and enforces per-user 2FA guess limiter (429)', async () => {
    const enc = makeMockEncryptionBond()
    const encryptedSecret = `${TWO_FACTOR_SECRET_ENC_PREFIX}${await enc.encrypt('BASE32SECRET', `user-2fa:${USER_ID}`)}`
    mockGet.mockImplementation((cat: string) => (cat === 'encryption' ? enc : undefined))
    mockFindOne.mockResolvedValue({
      id: USER_ID,
      passwordResetToken: TOKEN_HASH,
      passwordResetTokenAt: RECENT_AT,
      twoFactorSecret: encryptedSecret,
      pendingTwoFactorSecret: 'STALE-PENDING',
    })
    mockFindById.mockResolvedValue({ id: USER_ID, username: 'alice', twoFactorEnabled: true })
    mockTwoFactorVerify.mockResolvedValue({ valid: false })

    const handler = resetPassword(baseResource)

    // Missing 2FA code → 403 twoFactorRequired: true; token NOT consumed
    const missing = await handler(
      makeReq({ body: { token: RAW_TOKEN, password: 'NewStrongPassword1!' } }),
    )
    expect(missing).toEqual({
      statusCode: 403,
      body: {
        error: 'A two-factor code is required.',
        errorKey: 'user.error.twoFactorRequired',
        twoFactorRequired: true,
      },
    })
    expect(mockUpdateMany).not.toHaveBeenCalled()

    // 5 wrong guesses → 403 invalidTwoFactorToken, token STILL not consumed
    for (let i = 0; i < 5; i += 1) {
      const wrong = await handler(
        makeReq({
          body: { token: RAW_TOKEN, password: 'NewStrongPassword1!', twoFactorToken: '000000' },
        }),
      )
      expect(wrong.statusCode).toBe(403)
      expect(wrong.body).toMatchObject({ errorKey: 'user.error.invalidTwoFactorToken' })
    }
    expect(enc.decrypt).toHaveBeenCalledTimes(5)
    expect(mockUpdateMany).not.toHaveBeenCalled()

    // 6th attempt → 429 tooManyAttempts (even if code were valid!)
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 100 })
    const throttled = await handler(
      makeReq({
        body: { token: RAW_TOKEN, password: 'NewStrongPassword1!', twoFactorToken: '123456' },
      }),
    )
    expect(throttled.statusCode).toBe(429)
    expect(throttled.body).toMatchObject({ errorKey: 'user.error.tooManyAttempts' })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it('accepts single-use recoveryCode on resetPassword, clears pendingTwoFactorSecret, and runs onSessionsRevoked AFTER commit', async () => {
    const { codes, hashes } = generateRecoveryCodes(3)
    const rawRecoveryJson = JSON.stringify(hashes)
    const order: string[] = []

    const pgPool = { transaction: vi.fn() }
    mockHasPool.mockReturnValue(true)
    mockGetPool.mockReturnValue(pgPool)
    mockWithTransaction.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> => {
      order.push('tx:begin')
      const result = await fn()
      order.push('tx:commit')
      return result
    })

    const deleteByUserIdReturningIds = vi.fn(async () => {
      order.push('device:delete')
      return ['dev-1', 'dev-2']
    })
    mockGet.mockImplementation((cat: string) =>
      cat === 'device' ? { deleteByUserIdReturningIds } : undefined,
    )
    mockFindOne.mockResolvedValue({
      id: USER_ID,
      passwordResetToken: TOKEN_HASH,
      passwordResetTokenAt: RECENT_AT,
      twoFactorSecret: 'PLAIN-SECRET',
      pendingTwoFactorSecret: 'PENDING-SECRET',
      twoFactorRecoveryCodes: rawRecoveryJson,
    })
    mockFindById.mockResolvedValue({ id: USER_ID, twoFactorEnabled: true })
    mockTwoFactorVerify.mockResolvedValue({ valid: false })
    mockHash.mockResolvedValue('fresh-hash')
    mockUpdateMany.mockImplementation(async () => {
      order.push('secrets:update')
      return { data: null, affected: 1 }
    })

    const invalidateSpy = vi
      .spyOn(authorization, 'invalidateAllDeviceExistsCache')
      .mockImplementation(() => {
        order.push('cache:invalidate')
      })

    const onSessionsRevoked = vi.fn(async () => {
      order.push('hook:onSessionsRevoked')
    })

    const handler = resetPassword({ ...baseResource, hooks: { onSessionsRevoked } })
    const res = await handler(
      makeReq({
        body: {
          token: RAW_TOKEN,
          password: 'NewStrongPassword1!',
          recoveryCode: codes[1]!.toLowerCase().replace('-', ''),
        },
      }),
    )

    expect(res).toEqual({ statusCode: 200, body: { success: true } })
    expect(mockUpdateMany).toHaveBeenCalledWith(
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: USER_ID },
        { field: 'passwordResetToken', operator: '=', value: TOKEN_HASH },
        { field: 'twoFactorRecoveryCodes', operator: '=', value: rawRecoveryJson },
      ],
      {
        passwordHash: 'fresh-hash',
        passwordResetToken: null,
        passwordResetTokenAt: null,
        pendingTwoFactorSecret: null,
        twoFactorRecoveryCodes: JSON.stringify([hashes[0], hashes[2]]),
      },
    )
    expect(order).toEqual([
      'tx:begin',
      'secrets:update',
      'device:delete',
      'tx:commit',
      'cache:invalidate',
      'hook:onSessionsRevoked',
    ])
    expect(onSessionsRevoked).toHaveBeenCalledWith({
      userId: USER_ID,
      deviceIds: ['dev-1', 'dev-2'],
      reason: 'password_reset',
    })
    invalidateSpy.mockRestore()
  })

  it('accepts twoFactorCode alias on resetPassword (with priority twoFactorToken > twoFactorCode > recoveryCode)', async () => {
    mockFindOne.mockResolvedValue({
      id: USER_ID,
      passwordResetToken: TOKEN_HASH,
      passwordResetTokenAt: RECENT_AT,
      twoFactorSecret: 'PLAIN-SECRET',
      lastTwoFactorTimeStep: 400,
    })
    mockFindById.mockResolvedValue({ id: USER_ID, twoFactorEnabled: true })
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 401 })
    mockHash.mockResolvedValue('fresh-hash')
    mockUpdateMany.mockResolvedValue({ data: null, affected: 1 })

    const handler = resetPassword(baseResource)

    // Accepts twoFactorCode when twoFactorToken is absent/empty
    const res = await handler(
      makeReq({
        body: {
          token: RAW_TOKEN,
          password: 'NewStrongPassword1!',
          twoFactorToken: '',
          twoFactorCode: '654321',
          recoveryCode: 'AAAA-BBBB',
        },
      }),
    )
    expect(res).toEqual({ statusCode: 200, body: { success: true } })
    expect(mockTwoFactorVerify).toHaveBeenCalledWith({
      secret: 'PLAIN-SECRET',
      token: '654321',
      afterTimeStep: 400,
    })

    // Prefers twoFactorToken over twoFactorCode when both are non-empty
    mockTwoFactorVerify.mockClear()
    const res2 = await handler(
      makeReq({
        body: {
          token: RAW_TOKEN,
          password: 'NewStrongPassword1!',
          twoFactorToken: '111111',
          twoFactorCode: '222222',
        },
      }),
    )
    expect(res2).toEqual({ statusCode: 200, body: { success: true } })
    expect(mockTwoFactorVerify).toHaveBeenCalledWith({
      secret: 'PLAIN-SECRET',
      token: '111111',
      afterTimeStep: 400,
    })
  })
})

// ============================================================================
// 4. verifyTwoFactor: password gate, encryption at rest, recovery codes, disable revocation, regenerate
// ============================================================================

describe('verifyTwoFactor hardening', () => {
  const USER_ID = 'u-2fa'

  it('requires currentPassword on setup for password accounts, encrypts pending secret, and lets OAuth-only pass', async () => {
    const enc = makeMockEncryptionBond()
    mockGet.mockImplementation((cat: string) => (cat === 'encryption' ? enc : undefined))
    mockFindById.mockImplementation(async (table: string) =>
      table === 'usersSecrets'
        ? { id: USER_ID, passwordHash: 'stored-hash' }
        : { id: USER_ID, username: 'alice' },
    )
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const handler = verifyTwoFactor(baseResource)

    // Missing password → 400
    const missing = await handler(makeReq({ params: { id: USER_ID }, body: { action: 'setup' } }))
    expect(missing.statusCode).toBe(400)
    expect(missing.body).toMatchObject({ errorKey: 'user.error.currentPasswordRequired' })

    // Wrong password → 403
    mockCompare.mockResolvedValueOnce(false)
    const wrong = await handler(
      makeReq({ params: { id: USER_ID }, body: { action: 'setup', currentPassword: 'wrong' } }),
    )
    expect(wrong.statusCode).toBe(403)
    expect(wrong.body).toMatchObject({ errorKey: 'user.error.currentPasswordIncorrect' })

    // Right password (also works via `password` alias) → 200, encrypted at rest, plaintext returned
    mockCompare.mockResolvedValueOnce(true)
    const ok = await handler(
      makeReq({ params: { id: USER_ID }, body: { action: 'setup', password: 'correct' } }),
    )
    expect(ok.statusCode).toBe(200)
    expect(ok.body).toMatchObject({ secret: 'PLAIN-NEW-SECRET' })
    expect(mockUpdateById).toHaveBeenCalledWith('usersSecrets', USER_ID, {
      pendingTwoFactorSecret: `${TWO_FACTOR_SECRET_ENC_PREFIX}aes(PLAIN-NEW-SECRET|user-2fa:${USER_ID})`,
    })

    // OAuth-only account (no passwordHash) passes without password
    mockFindById.mockImplementation(async (table: string) =>
      table === 'usersSecrets' ? { id: USER_ID } : { id: USER_ID, username: 'oauth-alice' },
    )
    const oauthOk = await handler(makeReq({ params: { id: USER_ID }, body: { action: 'setup' } }))
    expect(oauthOk.statusCode).toBe(200)
  })

  it('encrypts active secret, returns configured recoveryCodes on enable, and falls back on missing column 42703', async () => {
    const enc = makeMockEncryptionBond()
    const encryptedPending = `${TWO_FACTOR_SECRET_ENC_PREFIX}aes(PENDING-BASE32|user-2fa:${USER_ID})`
    mockGet.mockImplementation((cat: string) => (cat === 'encryption' ? enc : undefined))
    mockFindById.mockResolvedValue({ id: USER_ID, pendingTwoFactorSecret: encryptedPending })
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 500 })
    mockUpdateMany.mockResolvedValue({ data: null, affected: 1 })
    mockUpdateById.mockResolvedValue({ data: null, affected: 1 })

    const handler = verifyTwoFactor({ ...baseResource, hooks: { recoveryCodeCount: 6 } })
    const res = await handler(
      makeReq({ params: { id: USER_ID }, body: { action: 'enable', token: '123456' } }),
    )

    expect(res.statusCode).toBe(200)
    const body = res.body as { twoFactorEnabled: boolean; recoveryCodes: string[] }
    expect(body.twoFactorEnabled).toBe(true)
    expect(body.recoveryCodes).toHaveLength(6)
    expect(mockTwoFactorVerify).toHaveBeenCalledWith(
      expect.objectContaining({ secret: 'PENDING-BASE32', token: '123456' }),
    )
    expect(mockUpdateMany).toHaveBeenCalledWith(
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: USER_ID },
        { field: 'lastTwoFactorTimeStep', operator: 'is_null' },
      ],
      expect.objectContaining({
        twoFactorSecret: `${TWO_FACTOR_SECRET_ENC_PREFIX}aes(PENDING-BASE32|user-2fa:${USER_ID})`,
        pendingTwoFactorSecret: null,
        lastTwoFactorTimeStep: 500,
        twoFactorRecoveryCodes: expect.any(String),
      }),
    )

    // Missing-column fallback (Postgres 42703): retries without twoFactorRecoveryCodes and succeeds
    mockUpdateMany
      .mockRejectedValueOnce(Object.assign(new Error('column missing'), { code: '42703' }))
      .mockResolvedValueOnce({ data: null, affected: 1 })
    const fallbackRes = await handler(
      makeReq({ params: { id: USER_ID }, body: { action: 'enable', token: '123456' } }),
    )
    expect(fallbackRes.statusCode).toBe(200)
    expect((fallbackRes.body as { recoveryCodes: string[] }).recoveryCodes).toEqual([])
  })

  it('requires password on disable, accepts recoveryCode, revokes other devices, and fires onSessionsRevoked post-commit', async () => {
    const { codes, hashes } = generateRecoveryCodes(2)
    const deleteOthersByUserIdReturningIds = vi.fn(async () => ['other-dev-1', 'other-dev-2'])
    mockGet.mockImplementation((cat: string) =>
      cat === 'device' ? { deleteOthersByUserIdReturningIds } : undefined,
    )
    mockFindById.mockResolvedValue({
      id: USER_ID,
      passwordHash: 'stored-hash',
      twoFactorSecret: 'ACTIVE-SECRET',
      twoFactorRecoveryCodes: JSON.stringify(hashes),
    })
    mockTwoFactorVerify.mockResolvedValue({ valid: false })
    mockUpdateMany.mockResolvedValue({ data: null, affected: 1 })
    mockUpdateById.mockResolvedValue({ data: null, affected: 1 })

    const onSessionsRevoked = vi.fn()
    const handler = verifyTwoFactor({ ...baseResource, hooks: { onSessionsRevoked } })

    // Missing currentPassword → 400
    const noPw = await handler(
      makeReq({ params: { id: USER_ID }, body: { action: 'disable', recoveryCode: codes[0] } }),
      makeRes('keep-dev'),
    )
    expect(noPw.statusCode).toBe(400)
    expect(noPw.body).toMatchObject({ errorKey: 'user.error.currentPasswordRequired' })

    // Valid password + recoveryCode → 200, other devices revoked, hook fired
    mockCompare.mockResolvedValueOnce(true)
    const ok = await handler(
      makeReq({
        params: { id: USER_ID },
        body: { action: 'disable', currentPassword: 'correct', recoveryCode: codes[0] },
      }),
      makeRes('keep-dev'),
    )
    expect(ok).toEqual({ statusCode: 200, body: { twoFactorEnabled: false } })
    expect(deleteOthersByUserIdReturningIds).toHaveBeenCalledWith(USER_ID, 'keep-dev')
    expect(onSessionsRevoked).toHaveBeenCalledWith({
      userId: USER_ID,
      deviceIds: ['other-dev-1', 'other-dev-2'],
      reason: 'two_factor_disabled',
    })
  })

  it('regenerates recovery codes only with valid currentPassword + live TOTP and guards TOTP replay', async () => {
    const enc = makeMockEncryptionBond()
    const encryptedActive = `${TWO_FACTOR_SECRET_ENC_PREFIX}aes(ACTIVE-BASE32|user-2fa:${USER_ID})`
    mockGet.mockImplementation((cat: string) => (cat === 'encryption' ? enc : undefined))
    mockFindById.mockResolvedValue({
      id: USER_ID,
      passwordHash: 'stored-hash',
      twoFactorSecret: encryptedActive,
      lastTwoFactorTimeStep: 700,
    })

    const handler = verifyTwoFactor({ ...baseResource, hooks: { recoveryCodeCount: 8 } })

    // Missing currentPassword → 400
    const noPw = await handler(
      makeReq({ params: { id: USER_ID }, body: { action: 'regenerate', token: '123456' } }),
    )
    expect(noPw.statusCode).toBe(400)
    expect(noPw.body).toMatchObject({ errorKey: 'user.error.currentPasswordRequired' })

    // Valid password + valid TOTP → 200 with 8 fresh recovery codes & atomic step update
    mockCompare.mockResolvedValueOnce(true)
    mockTwoFactorVerify.mockResolvedValueOnce({ valid: true, timeStep: 701 })
    mockUpdateMany.mockResolvedValueOnce({ data: null, affected: 1 })

    const ok = await handler(
      makeReq({
        params: { id: USER_ID },
        body: { action: 'regenerate', currentPassword: 'correct', token: '123456' },
      }),
    )
    expect(ok.statusCode).toBe(200)
    expect((ok.body as { recoveryCodes: string[] }).recoveryCodes).toHaveLength(8)
    expect(mockUpdateMany).toHaveBeenCalledWith(
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: USER_ID },
        { field: 'lastTwoFactorTimeStep', operator: '<', value: 701 },
      ],
      {
        lastTwoFactorTimeStep: 701,
        twoFactorRecoveryCodes: expect.any(String),
      },
    )

    // Replayed step (affected: 0) → 403
    mockCompare.mockResolvedValueOnce(true)
    mockTwoFactorVerify.mockResolvedValueOnce({ valid: true, timeStep: 701 })
    mockUpdateMany.mockResolvedValueOnce({ data: null, affected: 0 })
    const replay = await handler(
      makeReq({
        params: { id: USER_ID },
        body: { action: 'regenerate', currentPassword: 'correct', token: '123456' },
      }),
    )
    expect(replay.statusCode).toBe(403)
    expect(replay.body).toMatchObject({ errorKey: 'user.error.invalidToken' })
  })

  it('skips currentPassword on setup, disable, and regenerate when requirePasswordForTwoFactor is false', async () => {
    mockFindById.mockImplementation(async (table: string) =>
      table === 'usersSecrets'
        ? {
            id: USER_ID,
            passwordHash: 'stored-hash',
            twoFactorSecret: 'ACTIVE-SECRET',
            lastTwoFactorTimeStep: 800,
          }
        : { id: USER_ID, username: 'alice' },
    )
    mockUpdateById.mockResolvedValue({ data: null, affected: 1 })
    mockUpdateMany.mockResolvedValue({ data: null, affected: 1 })
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 801 })

    const handler = verifyTwoFactor({
      ...baseResource,
      hooks: { requirePasswordForTwoFactor: false },
    })

    // setup without currentPassword succeeds
    const setupRes = await handler(makeReq({ params: { id: USER_ID }, body: { action: 'setup' } }))
    expect(setupRes.statusCode).toBe(200)
    expect(setupRes.body).toMatchObject({ secret: 'PLAIN-NEW-SECRET' })

    // regenerate without currentPassword succeeds
    const regenRes = await handler(
      makeReq({ params: { id: USER_ID }, body: { action: 'regenerate', token: '123456' } }),
    )
    expect(regenRes.statusCode).toBe(200)
    expect((regenRes.body as { recoveryCodes: string[] }).recoveryCodes).toHaveLength(10)

    // disable without currentPassword succeeds
    const disableRes = await handler(
      makeReq({ params: { id: USER_ID }, body: { action: 'disable', token: '123456' } }),
      makeRes('keep-dev'),
    )
    expect(disableRes).toEqual({ statusCode: 200, body: { twoFactorEnabled: false } })
    expect(mockCompare).not.toHaveBeenCalled()
  })
})

// ============================================================================
// 5. logIn: encryption decrypt, single-use recovery code, 2FA guess limiter, serialization
// ============================================================================

describe('logIn hardening & concurrency serialization', () => {
  const USER_ID = 'u-login'

  it('decrypts encrypted 2FA secret, accepts single-use recovery code, and enforces 2FA guess limit', async () => {
    const enc = makeMockEncryptionBond()
    const { codes, hashes } = generateRecoveryCodes(2)
    let storedRecoveryJson = JSON.stringify(hashes)
    const encryptedSecret = `${TWO_FACTOR_SECRET_ENC_PREFIX}aes(LOGIN-SECRET|user-2fa:${USER_ID})`

    mockGet.mockImplementation((cat: string) => {
      if (cat === 'encryption') return enc
      if (cat === 'device') return { createSession: vi.fn(async () => 'dev-new') }
      return undefined
    })
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'alice', twoFactorEnabled: true })
    mockFindById.mockImplementation(async () => ({
      id: USER_ID,
      passwordHash: 'pw-hash',
      twoFactorSecret: encryptedSecret,
      twoFactorRecoveryCodes: storedRecoveryJson,
    }))
    mockCompare.mockResolvedValue(true)
    mockTwoFactorVerify.mockResolvedValue({ valid: false })
    mockUpdateMany.mockImplementation(
      async (
        _table: string,
        where: Array<{ field: string; value?: unknown }>,
        patch: Record<string, unknown>,
      ) => {
        const expected = where.find((w) => w.field === 'twoFactorRecoveryCodes')?.value
        if (expected !== storedRecoveryJson) return { data: null, affected: 0 }
        storedRecoveryJson = String(patch.twoFactorRecoveryCodes)
        return { data: null, affected: 1 }
      },
    )

    const handler = logIn(baseResource)

    // First login with recovery code succeeds and consumes ONLY that code
    const ok = await handler(
      makeReq({
        body: { username: 'alice', password: 'pw', twoFactorToken: codes[0] },
      }),
      makeRes(),
    )
    expect(ok.statusCode).toBe(200)
    expect(enc.decrypt).toHaveBeenCalledWith(
      `aes(LOGIN-SECRET|user-2fa:${USER_ID})`,
      `user-2fa:${USER_ID}`,
    )

    // Replaying the spent recovery code fails 5 times → 6th attempt returns 429
    for (let i = 0; i < 5; i += 1) {
      const fail = await handler(
        makeReq({
          body: { username: 'alice', password: 'pw', twoFactorToken: codes[0] },
        }),
        makeRes(),
      )
      expect(fail.statusCode).toBe(403)
      expect(fail.body).toMatchObject({ errorKey: 'user.error.invalidTwoFactorToken' })
    }

    const lockedOut = await handler(
      makeReq({
        body: { username: 'alice', password: 'pw', twoFactorToken: codes[1] },
      }),
      makeRes(),
    )
    expect(lockedOut.statusCode).toBe(429)
    expect(lockedOut.body).toMatchObject({ errorKey: 'user.error.tooManyAttempts' })
  })

  it('serializes concurrent logIn (old password) with resetPassword so no stale session survives', async () => {
    const rawToken = 'concurrent-reset-token'
    const tokenHash = hashResetToken(rawToken)
    const userRow = { id: USER_ID, username: 'alice', twoFactorEnabled: false }
    const secretsRow: Record<string, unknown> = {
      id: USER_ID,
      passwordHash: 'old-hash',
      passwordResetToken: tokenHash,
      passwordResetTokenAt: new Date(Date.now() - 10_000).toISOString(),
    }
    const activeDevices = new Set<string>(['existing-dev'])

    mockFindOne.mockImplementation(async (table: string) => {
      if (table === 'users') return { ...userRow }
      return secretsRow.passwordResetToken === tokenHash ? { ...secretsRow } : null
    })
    mockFindById.mockImplementation(async (table: string) =>
      table === 'users' ? { ...userRow } : { ...secretsRow },
    )
    mockCompare.mockImplementation(async (pw: string, stored: string) => {
      // Simulate slow bcrypt compare during login
      await new Promise((r) => setTimeout(r, 15))
      return (
        (pw === 'old-pw' && stored === 'old-hash') || (pw === 'new-pw-123' && stored === 'new-hash')
      )
    })
    mockHash.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10))
      return 'new-hash'
    })
    mockUpdateMany.mockImplementation(
      async (_table: string, _where: unknown, patch: Record<string, unknown>) => {
        if (secretsRow.passwordResetToken !== tokenHash) return { data: null, affected: 0 }
        Object.assign(secretsRow, patch)
        return { data: null, affected: 1 }
      },
    )
    mockGet.mockImplementation((cat: string) => {
      if (cat === 'device') {
        return {
          createSession: vi.fn(async () => {
            const id = `dev-${activeDevices.size + 1}`
            activeDevices.add(id)
            return id
          }),
          deleteByUserIdReturningIds: vi.fn(async () => {
            const deleted = [...activeDevices]
            activeDevices.clear()
            return deleted
          }),
        }
      }
      return undefined
    })

    const [loginResult, resetResult] = await Promise.all([
      logIn(baseResource)(makeReq({ body: { username: 'alice', password: 'old-pw' } }), makeRes()),
      resetPassword(baseResource)(makeReq({ body: { token: rawToken, password: 'new-pw-123' } })),
    ])

    expect(resetResult.statusCode).toBe(200)
    // Regardless of which acquired the per-user lock first, ZERO devices can survive reset!
    expect(activeDevices.size).toBe(0)
    expect([200, 403]).toContain(loginResult.statusCode)
  })

  it('serializes concurrent verifyTwoFactor(enable) with logIn so login sees updated twoFactorEnabled', async () => {
    const userRow = { id: USER_ID, username: 'alice', twoFactorEnabled: false }
    const secretsRow: Record<string, unknown> = {
      id: USER_ID,
      passwordHash: 'pw-hash',
      pendingTwoFactorSecret: 'NEW-2FA-SECRET',
    }

    let signalEnableInsideLock!: () => void
    const enableInsideLock = new Promise<void>((resolve) => {
      signalEnableInsideLock = resolve
    })
    let releaseEnable!: () => void
    const enableGate = new Promise<void>((resolve) => {
      releaseEnable = resolve
    })

    mockFindOne.mockImplementation(async () => ({ ...userRow }))
    mockFindById.mockImplementation(async (table: string) =>
      table === 'users' ? { ...userRow } : { ...secretsRow },
    )
    mockCompare.mockResolvedValue(true)
    mockTwoFactorVerify.mockImplementation(async () => {
      signalEnableInsideLock()
      await enableGate
      return { valid: true, timeStep: 999 }
    })
    mockUpdateMany.mockImplementation(
      async (_table: string, _where: unknown, patch: Record<string, unknown>) => {
        Object.assign(secretsRow, patch)
        return { data: null, affected: 1 }
      },
    )
    mockUpdateById.mockImplementation(
      async (table: string, _id: string, patch: Record<string, unknown>) => {
        if (table === 'users') Object.assign(userRow, patch)
        else Object.assign(secretsRow, patch)
        return { data: null, affected: 1 }
      },
    )
    mockGet.mockImplementation((cat: string) =>
      cat === 'device' ? { createSession: vi.fn(async () => 'dev-1') } : undefined,
    )

    // Start enable and wait until it deterministically holds the per-user lock
    const enablePromise = verifyTwoFactor(baseResource)(
      makeReq({ params: { id: USER_ID }, body: { action: 'enable', token: '123456' } }),
    )
    await enableInsideLock

    // Launch logIn while enable is mid-transaction (twoFactorEnabled is STILL false on initial lookup!)
    let loginSettled = false
    const loginPromise = logIn(baseResource)(
      makeReq({ body: { username: 'alice', password: 'pw' } }),
      makeRes(),
    ).then((r) => {
      loginSettled = true
      return r
    })

    // Give microtasks a chance to run: logIn MUST block on the user lock while enable runs
    await new Promise((r) => setTimeout(r, 10))
    expect(loginSettled).toBe(false)

    releaseEnable()
    const [enableRes, loginRes] = await Promise.all([enablePromise, loginPromise])
    expect(enableRes.statusCode).toBe(200)
    // Because logIn waited on the lock and re-read user/secrets, it observes 2FA enabled → 206!
    expect(loginRes).toEqual({ statusCode: 206, body: { twoFactorRequired: true } })
  })

  it('acquires pg_advisory_xact_lock via withUserTransactionLock, runs authorization.setAsync strictly post-commit, and accepts twoFactorCode alias', async () => {
    const order: string[] = []
    const txQuery = vi.fn(async (sql: string) => {
      if (sql.includes('pg_advisory_xact_lock')) {
        order.push('tx:advisory_lock')
      }
      return { rows: [] }
    })
    const pgPool = { transaction: vi.fn() }
    mockHasPool.mockReturnValue(true)
    mockGetPool.mockReturnValue(pgPool)
    let activeTx: { query: typeof txQuery } | undefined
    mockGetActiveTransaction.mockImplementation(() => activeTx)
    mockWithTransaction.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> => {
      order.push('tx:begin')
      activeTx = { query: txQuery }
      try {
        const result = await fn()
        order.push('tx:commit')
        return result
      } finally {
        activeTx = undefined
      }
    })

    mockGet.mockImplementation((cat: string) =>
      cat === 'device'
        ? {
            createSession: vi.fn(async () => {
              order.push('device:createSession')
              return 'dev-tx-1'
            }),
          }
        : undefined,
    )
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'alice', twoFactorEnabled: true })
    mockFindById.mockResolvedValue({
      id: USER_ID,
      passwordHash: 'pw-hash',
      twoFactorSecret: 'LOGIN-SECRET',
      lastTwoFactorTimeStep: 200,
    })
    mockCompare.mockResolvedValue(true)
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 201 })
    mockUpdateMany.mockResolvedValue({ data: null, affected: 1 })

    const setAsyncSpy = vi.spyOn(authorization, 'setAsync').mockImplementation(async () => {
      order.push('auth:setAsync')
      return 'signed-access-token'
    })
    mockTrack.mockImplementation((event?: { name?: string }) => {
      if (event?.name === 'user.login') {
        order.push('analytics:user.login')
      }
      return { catch: vi.fn() }
    })

    const res = await logIn(baseResource)(
      makeReq({
        body: { username: 'alice', password: 'pw', twoFactorCode: '789012' },
      }),
      makeRes(),
    )

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ accessToken: 'signed-access-token' })
    expect(mockWithTransaction).toHaveBeenCalledTimes(1)
    expect(txQuery).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `molecule:user:${USER_ID}`,
    ])
    expect(mockTwoFactorVerify).toHaveBeenCalledWith({
      secret: 'LOGIN-SECRET',
      token: '789012',
      afterTimeStep: 200,
    })
    expect(order).toEqual([
      'tx:begin',
      'tx:advisory_lock',
      'device:createSession',
      'tx:commit',
      'auth:setAsync',
      'analytics:user.login',
    ])

    // If the transaction rolls back (throws on commit), authorization.setAsync and user.login analytics must NEVER run
    setAsyncSpy.mockClear()
    mockTrack.mockClear()
    mockWithTransaction.mockImplementationOnce(async <T>(fn: () => Promise<T>): Promise<T> => {
      await fn()
      throw new Error('serialization failure on COMMIT')
    })

    const rollbackRes = await logIn(baseResource)(
      makeReq({
        body: { username: 'alice', password: 'pw', twoFactorCode: '789012' },
      }),
      makeRes(),
    )
    expect(rollbackRes.statusCode).toBe(500)
    expect(rollbackRes.body).toMatchObject({ errorKey: 'user.error.loginFailed' })
    expect(setAsyncSpy).not.toHaveBeenCalled()
    expect(mockTrack.mock.calls.some((call) => call[0]?.name === 'user.login')).toBe(false)
    setAsyncSpy.mockRestore()
  })
})

// ============================================================================
// 6. onSessionsRevoked in updatePassword & del (with returningIds, legacy fallback, error isolation)
// ============================================================================

describe('onSessionsRevoked across updatePassword and del', () => {
  it('updatePassword passes deleted deviceIds and swallows hook errors without failing the response', async () => {
    const deleteOthersByUserIdReturningIds = vi.fn(async () => ['dev-b', 'dev-c'])
    mockGet.mockImplementation((cat: string) =>
      cat === 'device' ? { deleteOthersByUserIdReturningIds } : undefined,
    )
    mockFindById.mockResolvedValue({ id: 'u1', passwordHash: 'old-hash' })
    mockCompare.mockResolvedValue(true)
    mockHash.mockResolvedValue('new-hash')
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const onSessionsRevoked = vi.fn(async () => {
      throw new Error('webhook failed')
    })

    const res = await updatePassword({ ...baseResource, hooks: { onSessionsRevoked } })(
      makeReq({
        params: { id: 'u1' },
        body: { currentPassword: 'oldPassword1', newPassword: 'newPassword2!' },
      }),
      makeRes('dev-a'),
    )

    expect(res).toEqual({ statusCode: 200, body: { success: true } })
    expect(deleteOthersByUserIdReturningIds).toHaveBeenCalledWith('u1', 'dev-a')
    expect(onSessionsRevoked).toHaveBeenCalledWith({
      userId: 'u1',
      deviceIds: ['dev-b', 'dev-c'],
      reason: 'password_change',
    })
  })

  it('del captures deleted deviceIds when supported, falls back to null on older DeviceService, and swallows hook errors', async () => {
    mockDeleteById.mockResolvedValue({ affected: 1 })
    const deleteByUserIdReturningIds = vi.fn(async () => ['d1', 'd2'])
    mockGet.mockImplementation((cat: string) =>
      cat === 'device' ? { deleteByUserIdReturningIds } : undefined,
    )

    const onSessionsRevoked = vi.fn(async () => {
      throw new Error('pubsub offline')
    })

    const res1 = await del({ ...baseResource, hooks: { onSessionsRevoked } })(
      makeReq({ params: { id: 'u1' } }),
      makeRes(),
    )
    expect(res1).toEqual({ statusCode: 200, body: { props: { id: 'u1' } } })
    expect(onSessionsRevoked).toHaveBeenCalledWith({
      userId: 'u1',
      deviceIds: ['d1', 'd2'],
      reason: 'account_deleted',
    })

    // Older DeviceService with only deleteByUserId → passes deviceIds: null
    onSessionsRevoked.mockClear()
    const deleteByUserId = vi.fn(async () => undefined)
    mockGet.mockImplementation((cat: string) => (cat === 'device' ? { deleteByUserId } : undefined))
    const res2 = await del({ ...baseResource, hooks: { onSessionsRevoked } })(
      makeReq({ params: { id: 'u2' } }),
      makeRes(),
    )
    expect(res2.statusCode).toBe(200)
    expect(deleteByUserId).toHaveBeenCalledWith('u2')
    expect(onSessionsRevoked).toHaveBeenCalledWith({
      userId: 'u2',
      deviceIds: null,
      reason: 'account_deleted',
    })
  })
})

// ============================================================================
// 7. updatePassword: transaction lock, pendingTwoFactorSecret clear, optional 2FA step-up
// ============================================================================

describe('updatePassword transaction lock, pending 2FA cleanup & optional 2FA step-up', () => {
  const USER_ID = 'u-upw'

  it('uses withUserTransactionLock (pg_advisory_xact_lock), always clears pendingTwoFactorSecret: null, and fires onSessionsRevoked post-commit', async () => {
    const order: string[] = []
    const txQuery = vi.fn(async (sql: string) => {
      if (sql.includes('pg_advisory_xact_lock')) order.push('tx:advisory_lock')
      return { rows: [] }
    })
    const pgPool = { transaction: vi.fn() }
    mockHasPool.mockReturnValue(true)
    mockGetPool.mockReturnValue(pgPool)
    let activeTx: { query: typeof txQuery } | undefined
    mockGetActiveTransaction.mockImplementation(() => activeTx)
    mockWithTransaction.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> => {
      order.push('tx:begin')
      activeTx = { query: txQuery }
      try {
        const result = await fn()
        order.push('tx:commit')
        return result
      } finally {
        activeTx = undefined
      }
    })

    const deleteOthersByUserIdReturningIds = vi.fn(async () => {
      order.push('device:delete')
      return ['other-1']
    })
    mockGet.mockImplementation((cat: string) =>
      cat === 'device' ? { deleteOthersByUserIdReturningIds } : undefined,
    )
    mockFindById.mockResolvedValue({
      id: USER_ID,
      passwordHash: 'old-hash',
      pendingTwoFactorSecret: 'STALE-PENDING',
    })
    mockCompare.mockResolvedValue(true)
    mockHash.mockResolvedValue('new-hash')
    mockUpdateById.mockImplementation(async () => {
      order.push('secrets:updateById')
      return { affected: 1 }
    })

    const onSessionsRevoked = vi.fn(async () => {
      order.push('hook:onSessionsRevoked')
    })

    const res = await updatePassword({ ...baseResource, hooks: { onSessionsRevoked } })(
      makeReq({
        params: { id: USER_ID },
        body: { currentPassword: 'oldPassword1', newPassword: 'newPassword2!' },
      }),
      makeRes('keep-dev'),
    )

    expect(res).toEqual({ statusCode: 200, body: { success: true } })
    expect(txQuery).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `molecule:user:${USER_ID}`,
    ])
    expect(mockUpdateById).toHaveBeenCalledWith('usersSecrets', USER_ID, {
      passwordHash: 'new-hash',
      passwordResetToken: null,
      passwordResetTokenAt: null,
      pendingTwoFactorSecret: null,
    })
    expect(order).toEqual([
      'tx:begin',
      'tx:advisory_lock',
      'secrets:updateById',
      'device:delete',
      'tx:commit',
      'hook:onSessionsRevoked',
    ])
  })

  it('enforces requireTwoFactorOnPasswordChange: 403 missing, 403 invalid, 429 guess limit, 200 TOTP, 200 recovery code + replay rejection', async () => {
    const enc = makeMockEncryptionBond()
    const { codes, hashes } = generateRecoveryCodes(3)
    let storedRecoveryJson = JSON.stringify(hashes)
    let storedStep: number | undefined = 300
    const encryptedSecret = `${TWO_FACTOR_SECRET_ENC_PREFIX}aes(UPW-SECRET|user-2fa:${USER_ID})`

    mockGet.mockImplementation((cat: string) => (cat === 'encryption' ? enc : undefined))
    mockCompare.mockResolvedValue(true)
    mockHash.mockResolvedValue('updated-hash')

    const setMocksFor2FAUser = (overrides: Record<string, unknown> = {}) => {
      mockFindById.mockImplementation(async (table: string) =>
        table === 'usersSecrets'
          ? {
              id: USER_ID,
              passwordHash: 'old-hash',
              twoFactorSecret: encryptedSecret,
              pendingTwoFactorSecret: 'STALE-PENDING',
              lastTwoFactorTimeStep: storedStep,
              twoFactorRecoveryCodes: storedRecoveryJson,
              ...overrides,
            }
          : { id: USER_ID, username: 'alice', twoFactorEnabled: true },
      )
    }
    setMocksFor2FAUser()

    const handler = updatePassword({
      ...baseResource,
      hooks: { requireTwoFactorOnPasswordChange: true },
    })

    // 1. Missing 2FA secret on a 2FA-enabled user → 500 twoFactorVerificationUnavailable
    setMocksFor2FAUser({ twoFactorSecret: null })
    const noSecret = await handler(
      makeReq({
        params: { id: USER_ID },
        body: {
          currentPassword: 'oldPassword1',
          newPassword: 'newPassword2!',
          twoFactorCode: '123456',
        },
      }),
    )
    expect(noSecret.statusCode).toBe(500)
    expect(noSecret.body).toMatchObject({ errorKey: 'user.error.twoFactorVerificationUnavailable' })
    setMocksFor2FAUser()

    // 2. Missing 2FA code → 403 with twoFactorRequired: true
    const missing = await handler(
      makeReq({
        params: { id: USER_ID },
        body: { currentPassword: 'oldPassword1', newPassword: 'newPassword2!' },
      }),
    )
    expect(missing).toEqual({
      statusCode: 403,
      body: {
        error: 'A two-factor code is required.',
        errorKey: 'user.error.twoFactorRequired',
        twoFactorRequired: true,
      },
    })
    expect(mockHash).not.toHaveBeenCalled()
    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(mockUpdateById).not.toHaveBeenCalled()

    // 3. 5 invalid attempts → 403 invalidTwoFactorToken, 6th → 429 tooManyAttempts
    mockTwoFactorVerify.mockResolvedValue({ valid: false })
    for (let i = 0; i < 5; i += 1) {
      const bad = await handler(
        makeReq({
          params: { id: USER_ID },
          body: {
            currentPassword: 'oldPassword1',
            newPassword: 'newPassword2!',
            twoFactorCode: '000000',
          },
        }),
      )
      expect(bad.statusCode).toBe(403)
      expect(bad.body).toMatchObject({ errorKey: 'user.error.invalidTwoFactorToken' })
    }

    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 301 })
    const throttled = await handler(
      makeReq({
        params: { id: USER_ID },
        body: {
          currentPassword: 'oldPassword1',
          newPassword: 'newPassword2!',
          twoFactorCode: '123456',
        },
      }),
    )
    expect(throttled.statusCode).toBe(429)
    expect(throttled.body).toMatchObject({ errorKey: 'user.error.tooManyAttempts' })
    expect(mockUpdateMany).not.toHaveBeenCalled()

    // 4. Valid TOTP → 200, WHERE-guarded updateMany persists hash + cleared fields + step
    resetSecurityLimitsForTests()
    mockTwoFactorVerify.mockResolvedValueOnce({ valid: true, timeStep: 301 })
    mockUpdateMany.mockResolvedValueOnce({ data: null, affected: 1 })
    const okTotp = await handler(
      makeReq({
        params: { id: USER_ID },
        body: {
          currentPassword: 'oldPassword1',
          newPassword: 'newPassword2!',
          twoFactorToken: '123456',
        },
      }),
    )
    expect(okTotp).toEqual({ statusCode: 200, body: { success: true } })
    expect(mockTwoFactorVerify).toHaveBeenCalledWith({
      secret: 'UPW-SECRET',
      token: '123456',
      afterTimeStep: 300,
    })
    expect(mockUpdateMany).toHaveBeenCalledWith(
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: USER_ID },
        { field: 'lastTwoFactorTimeStep', operator: '<', value: 301 },
      ],
      {
        passwordHash: 'updated-hash',
        passwordResetToken: null,
        passwordResetTokenAt: null,
        pendingTwoFactorSecret: null,
        lastTwoFactorTimeStep: 301,
      },
    )

    // 5. Concurrent TOTP replay race (affected: 0) → 403 invalidTwoFactorToken
    mockTwoFactorVerify.mockResolvedValueOnce({ valid: true, timeStep: 301 })
    mockUpdateMany.mockResolvedValueOnce({ data: null, affected: 0 })
    const totpRace = await handler(
      makeReq({
        params: { id: USER_ID },
        body: {
          currentPassword: 'oldPassword1',
          newPassword: 'newPassword2!',
          twoFactorCode: '123456',
        },
      }),
    )
    expect(totpRace.statusCode).toBe(403)
    expect(totpRace.body).toMatchObject({ errorKey: 'user.error.invalidTwoFactorToken' })

    // 6. Single-use recovery code → 200, consumes ONLY matched code; replay → 403
    resetSecurityLimitsForTests()
    storedStep = 301
    mockTwoFactorVerify.mockResolvedValue({ valid: false })
    mockUpdateMany.mockImplementation(
      async (
        _table: string,
        where: Array<{ field: string; value?: unknown }>,
        patch: Record<string, unknown>,
      ) => {
        const expected = where.find((w) => w.field === 'twoFactorRecoveryCodes')?.value
        if (expected !== storedRecoveryJson) return { data: null, affected: 0 }
        storedRecoveryJson = String(patch.twoFactorRecoveryCodes)
        return { data: null, affected: 1 }
      },
    )

    const okRecovery = await handler(
      makeReq({
        params: { id: USER_ID },
        body: {
          currentPassword: 'oldPassword1',
          newPassword: 'newPassword3!',
          recoveryCode: codes[1]!.toLowerCase().replace('-', ''),
        },
      }),
    )
    expect(okRecovery).toEqual({ statusCode: 200, body: { success: true } })
    expect(JSON.parse(storedRecoveryJson)).toEqual([hashes[0], hashes[2]])

    // Replaying the spent recovery code is rejected with 403
    const replayedRecovery = await handler(
      makeReq({
        params: { id: USER_ID },
        body: {
          currentPassword: 'oldPassword1',
          newPassword: 'newPassword4!',
          recoveryCode: codes[1],
        },
      }),
    )
    expect(replayedRecovery.statusCode).toBe(403)
    expect(replayedRecovery.body).toMatchObject({ errorKey: 'user.error.invalidTwoFactorToken' })

    // 7. Unexpected verify throw refunds guess slot and returns 500 twoFactorVerificationUnavailable
    resetSecurityLimitsForTests()
    mockTwoFactorVerify.mockRejectedValueOnce(new Error('KMS timeout'))
    const verifyErr = await handler(
      makeReq({
        params: { id: USER_ID },
        body: {
          currentPassword: 'oldPassword1',
          newPassword: 'newPassword4!',
          twoFactorCode: '123456',
        },
      }),
    )
    expect(verifyErr.statusCode).toBe(500)
    expect(verifyErr.body).toMatchObject({
      errorKey: 'user.error.twoFactorVerificationUnavailable',
    })
    const guessQuota = await checkSecurityLimit(`sec:2fa:guess:${USER_ID}`, {
      max: 5,
      windowSeconds: 900,
    })
    expect(guessQuota.remaining).toBe(5)

    // 8. When requireTwoFactorOnPasswordChange is true but user.twoFactorEnabled is false, updates via updateById without 2FA
    mockFindById.mockImplementation(async (table: string) =>
      table === 'usersSecrets'
        ? { id: USER_ID, passwordHash: 'old-hash', pendingTwoFactorSecret: 'STALE' }
        : { id: USER_ID, username: 'alice', twoFactorEnabled: false },
    )
    mockUpdateById.mockResolvedValueOnce({ data: null, affected: 1 })
    const non2faRes = await handler(
      makeReq({
        params: { id: USER_ID },
        body: { currentPassword: 'oldPassword1', newPassword: 'newPassword5!' },
      }),
    )
    expect(non2faRes).toEqual({ statusCode: 200, body: { success: true } })
    expect(mockUpdateById).toHaveBeenCalledWith('usersSecrets', USER_ID, {
      passwordHash: 'updated-hash',
      passwordResetToken: null,
      passwordResetTokenAt: null,
      pendingTwoFactorSecret: null,
    })
  })
})

// ============================================================================
// 8. Keyed HMAC recovery codes, custom recoveryCodeLength, acquireUserLock & del 2FA gate
// ============================================================================

describe('keyed HMAC recovery codes, acquireUserLock hook, and del requireTwoFactorOnDelete', () => {
  const USER_ID = 'u-hmac-lock'

  it('exports DEFAULT_RECOVERY_CODE_LENGTH (20) and verifyUserTwoFactor from package root', () => {
    expect(DEFAULT_RECOVERY_CODE_LENGTH).toBe(20)
    expect(rootIndex.DEFAULT_RECOVERY_CODE_LENGTH).toBe(20)
    expect(typeof rootIndex.verifyUserTwoFactor).toBe('function')
    expect(typeof rootIndex.utilities.verifyUserTwoFactor).toBe('function')
  })

  it('threads recoveryCodeLength, recoveryCodeSecret (HMAC-SHA256 + legacy compat), and acquireUserLock through verifyTwoFactor, logIn, resetPassword, and updatePassword', async () => {
    const order: string[] = []
    const txQuery = vi.fn(async (sql: string) => {
      if (sql.includes('pg_advisory_xact_lock')) order.push('tx:advisory_lock')
      return { rows: [] }
    })
    const pgPool = { transaction: vi.fn() }
    let activeTx: { query: typeof txQuery } | undefined
    mockHasPool.mockReturnValue(true)
    mockGetPool.mockReturnValue(pgPool)
    mockGetActiveTransaction.mockImplementation(() => activeTx)
    mockWithTransaction.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> => {
      order.push('tx:begin')
      activeTx = { query: txQuery }
      try {
        const result = await fn()
        order.push('tx:commit')
        return result
      } finally {
        activeTx = undefined
      }
    })

    const acquireUserLock = vi.fn(async (uid: string) => {
      order.push(`hook:acquireUserLock:${uid}`)
    })
    const secret = 'tenant-recovery-hmac-secret'

    // 1. verifyTwoFactor(enable): generates custom-length recovery codes and stores hmac-v1 hashes
    let persistedHashesJson = ''
    mockFindById.mockResolvedValue({
      id: USER_ID,
      pendingTwoFactorSecret: 'PENDING-SECRET',
    })
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 100 })
    mockUpdateMany.mockImplementation(
      async (_t: string, _w: unknown, patch: Record<string, unknown>) => {
        if (typeof patch.twoFactorRecoveryCodes === 'string') {
          persistedHashesJson = patch.twoFactorRecoveryCodes
        }
        return { data: null, affected: 1 }
      },
    )
    mockUpdateById.mockResolvedValue({ data: null, affected: 1 })

    const enableRes = await verifyTwoFactor({
      ...baseResource,
      hooks: {
        recoveryCodeCount: 4,
        recoveryCodeLength: 16,
        recoveryCodeSecret: secret,
        acquireUserLock,
      },
    })(makeReq({ params: { id: USER_ID }, body: { action: 'enable', token: '123456' } }))

    expect(enableRes.statusCode).toBe(200)
    const { recoveryCodes } = enableRes.body as { recoveryCodes: string[] }
    expect(recoveryCodes).toHaveLength(4)
    for (const code of recoveryCodes) {
      expect(code).toMatch(
        /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){3}$/,
      )
    }
    const storedHashes = JSON.parse(persistedHashesJson) as string[]
    expect(storedHashes).toHaveLength(4)
    for (const h of storedHashes) {
      expect(h.startsWith(RECOVERY_CODE_HMAC_PREFIX)).toBe(true)
    }
    expect(order).toEqual([
      'tx:begin',
      'tx:advisory_lock',
      `hook:acquireUserLock:${USER_ID}`,
      'tx:commit',
    ])

    // Add a legacy 8-char <saltHex>:<sha256Hex> code alongside the hmac-v1 hashes.
    const legacyCode = '2345-ABCD'
    const legacySalt = crypto.randomBytes(16).toString('hex')
    const legacyHash = `${legacySalt}:${crypto
      .createHash('sha256')
      .update(`${legacySalt}:${normalizeRecoveryCode(legacyCode)}`)
      .digest('hex')}`
    let liveRecoveryJson = JSON.stringify([...storedHashes, legacyHash])

    // 2. logIn: rejects with wrong recoveryCodeSecret, accepts hmac-v1 code with matching secret, runs acquireUserLock
    order.length = 0
    mockGet.mockImplementation((cat: string) =>
      cat === 'device' ? { createSession: vi.fn(async () => 'dev-1') } : undefined,
    )
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'alice', twoFactorEnabled: true })
    mockFindById.mockImplementation(async () => ({
      id: USER_ID,
      passwordHash: 'pw-hash',
      twoFactorSecret: 'ACTIVE-SECRET',
      twoFactorRecoveryCodes: liveRecoveryJson,
    }))
    mockCompare.mockResolvedValue(true)
    mockTwoFactorVerify.mockResolvedValue({ valid: false })
    mockUpdateMany.mockImplementation(
      async (_t: string, _w: unknown, patch: Record<string, unknown>) => {
        if (typeof patch.twoFactorRecoveryCodes === 'string') {
          liveRecoveryJson = patch.twoFactorRecoveryCodes
        }
        return { data: null, affected: 1 }
      },
    )

    const badSecretLogin = await logIn({
      ...baseResource,
      hooks: { recoveryCodeSecret: 'wrong-secret' },
    })(
      makeReq({ body: { username: 'alice', password: 'pw', twoFactorToken: recoveryCodes[0] } }),
      makeRes(),
    )
    expect(badSecretLogin.statusCode).toBe(403)

    resetSecurityLimitsForTests()
    const okLogin = await logIn({
      ...baseResource,
      hooks: { recoveryCodeSecret: secret, acquireUserLock },
    })(
      makeReq({ body: { username: 'alice', password: 'pw', twoFactorToken: recoveryCodes[0] } }),
      makeRes(),
    )
    expect(okLogin.statusCode).toBe(200)
    expect(acquireUserLock).toHaveBeenCalledWith(USER_ID)

    // 3. resetPassword: accepts keyed hmac-v1 recovery code with matching recoveryCodeSecret
    const rawResetToken = 'reset-tok-hmac'
    const resetTokenHash = hashResetToken(rawResetToken)
    mockFindOne.mockResolvedValue({
      id: USER_ID,
      passwordResetToken: resetTokenHash,
      passwordResetTokenAt: new Date(Date.now() - 5000).toISOString(),
      twoFactorSecret: 'ACTIVE-SECRET',
      twoFactorRecoveryCodes: liveRecoveryJson,
    })
    mockFindById.mockResolvedValue({ id: USER_ID, twoFactorEnabled: true })
    mockHash.mockResolvedValue('new-pw-hash')

    const resetOk = await resetPassword({
      ...baseResource,
      hooks: { recoveryCodeSecret: secret, acquireUserLock },
    })(
      makeReq({
        body: { token: rawResetToken, password: 'NewPassword123!', recoveryCode: recoveryCodes[1] },
      }),
    )
    expect(resetOk).toEqual({ statusCode: 200, body: { success: true } })

    // 4. updatePassword (requireTwoFactorOnPasswordChange): accepts keyed hmac-v1 code AND legacy 8-char code
    mockFindById.mockImplementation(async (table: string) =>
      table === 'usersSecrets'
        ? {
            id: USER_ID,
            passwordHash: 'old-hash',
            twoFactorSecret: 'ACTIVE-SECRET',
            twoFactorRecoveryCodes: liveRecoveryJson,
          }
        : { id: USER_ID, twoFactorEnabled: true },
    )
    const upwHmac = await updatePassword({
      ...baseResource,
      hooks: {
        requireTwoFactorOnPasswordChange: true,
        recoveryCodeSecret: secret,
        acquireUserLock,
      },
    })(
      makeReq({
        params: { id: USER_ID },
        body: {
          currentPassword: 'oldPassword1',
          newPassword: 'newPassword2!',
          recoveryCode: recoveryCodes[2],
        },
      }),
    )
    expect(upwHmac).toEqual({ statusCode: 200, body: { success: true } })

    // 5. verifyTwoFactor(disable): accepts legacy 8-char <saltHex>:<sha256Hex> code even while HMAC secret is active
    const disableLegacy = await verifyTwoFactor({
      ...baseResource,
      hooks: { recoveryCodeSecret: secret, acquireUserLock },
    })(
      makeReq({
        params: { id: USER_ID },
        body: { action: 'disable', currentPassword: 'oldPassword1', recoveryCode: legacyCode },
      }),
      makeRes('keep-dev'),
    )
    expect(disableLegacy).toEqual({ statusCode: 200, body: { twoFactorEnabled: false } })
  })

  it('enforces requireTwoFactorOnDelete in handlers.del with matching status codes, Retry-After, transaction lock, and post-commit revocation', async () => {
    const secret = 'del-recovery-secret'
    const { codes, hashes } = generateRecoveryCodes(2, { secret })
    const order: string[] = []
    const txQuery = vi.fn(async (sql: string) => {
      if (sql.includes('pg_advisory_xact_lock')) order.push('tx:advisory_lock')
      return { rows: [] }
    })
    const pgPool = { transaction: vi.fn() }
    let activeTx: { query: typeof txQuery } | undefined
    mockHasPool.mockReturnValue(true)
    mockGetPool.mockReturnValue(pgPool)
    mockGetActiveTransaction.mockImplementation(() => activeTx)
    mockWithTransaction.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> => {
      order.push('tx:begin')
      activeTx = { query: txQuery }
      try {
        const result = await fn()
        order.push('tx:commit')
        return result
      } finally {
        activeTx = undefined
      }
    })

    const deleteByUserIdReturningIds = vi.fn(async () => {
      order.push('device:delete')
      return ['d-1', 'd-2']
    })
    mockGet.mockImplementation((cat: string) =>
      cat === 'device' ? { deleteByUserIdReturningIds } : undefined,
    )

    const acquireUserLock = vi.fn(async () => {
      order.push('hook:acquireUserLock')
    })
    const onSessionsRevoked = vi.fn(async () => {
      order.push('hook:onSessionsRevoked')
    })
    const invalidateSpy = vi
      .spyOn(authorization, 'invalidateAllDeviceExistsCache')
      .mockImplementation(() => {
        order.push('cache:invalidate')
      })

    const handler = del({
      ...baseResource,
      hooks: {
        requireTwoFactorOnDelete: true,
        recoveryCodeSecret: secret,
        acquireUserLock,
        onSessionsRevoked,
      },
    })

    // 1. User not found -> 404
    mockFindById.mockResolvedValueOnce(null)
    const notFound = await handler(makeReq({ params: { id: USER_ID } }), makeRes())
    expect(notFound.statusCode).toBe(404)
    expect(notFound.body).toMatchObject({ errorKey: 'user.error.notFound' })
    expect(mockDeleteById).not.toHaveBeenCalled()

    // Wire 2FA-enabled user
    const wire2FAUser = (overrides: Record<string, unknown> = {}) => {
      mockFindById.mockImplementation(async (table: string) =>
        table === 'usersSecrets'
          ? {
              id: USER_ID,
              twoFactorSecret: 'DEL-2FA-SECRET',
              lastTwoFactorTimeStep: 500,
              twoFactorRecoveryCodes: JSON.stringify(hashes),
              ...overrides,
            }
          : { id: USER_ID, username: 'alice', twoFactorEnabled: true },
      )
    }
    wire2FAUser()

    // 2. Missing 2FA code -> 403 twoFactorRequired: true (no deletion, no guess consumed)
    const missing = await handler(makeReq({ params: { id: USER_ID }, body: {} }), makeRes())
    expect(missing).toEqual({
      statusCode: 403,
      body: {
        error: 'A two-factor code is required.',
        errorKey: 'user.error.twoFactorRequired',
        twoFactorRequired: true,
      },
    })
    expect(mockDeleteById).not.toHaveBeenCalled()

    // 3. 5 wrong codes -> 403 invalidTwoFactorToken, 6th -> 429 tooManyAttempts + Retry-After header
    mockTwoFactorVerify.mockResolvedValue({ valid: false })
    for (let i = 0; i < 5; i += 1) {
      const bad = await handler(
        makeReq({ params: { id: USER_ID }, body: { twoFactorCode: '000000' } }),
        makeRes(),
      )
      expect(bad.statusCode).toBe(403)
      expect(bad.body).toMatchObject({ errorKey: 'user.error.invalidTwoFactorToken' })
    }
    const rateLimited = await handler(
      makeReq({ params: { id: USER_ID }, body: { twoFactorCode: '123456' } }),
      makeRes(),
    )
    expect(rateLimited.statusCode).toBe(429)
    expect(rateLimited.body).toMatchObject({ errorKey: 'user.error.tooManyAttempts' })
    expect(
      Number((rateLimited as { headers?: Record<string, string> }).headers?.['Retry-After']),
    ).toBeGreaterThan(0)
    expect(mockDeleteById).not.toHaveBeenCalled()

    // 4. Valid TOTP -> 200; verify, delete user/secrets/devices inside tx, invalidate & notify AFTER commit
    resetSecurityLimitsForTests()
    order.length = 0
    mockTwoFactorVerify.mockResolvedValueOnce({ valid: true, timeStep: 501 })
    mockUpdateMany.mockImplementationOnce(async () => {
      order.push('2fa:consume_step')
      return { data: null, affected: 1 }
    })
    mockDeleteById.mockImplementation(async (table: string) => {
      order.push(`delete:${table}`)
      return { affected: 1 }
    })

    const okTotp = await handler(
      makeReq({ params: { id: USER_ID }, body: { token: '654321' } }),
      makeRes(),
    )
    expect(okTotp).toEqual({ statusCode: 200, body: { props: { id: USER_ID } } })
    expect(order).toEqual([
      'tx:begin',
      'tx:advisory_lock',
      'hook:acquireUserLock',
      '2fa:consume_step',
      'delete:users',
      'delete:usersSecrets',
      'device:delete',
      'tx:commit',
      'cache:invalidate',
      'hook:onSessionsRevoked',
    ])
    expect(onSessionsRevoked).toHaveBeenCalledWith({
      userId: USER_ID,
      deviceIds: ['d-1', 'd-2'],
      reason: 'account_deleted',
    })

    // 5. Valid single-use HMAC recovery code -> 200
    resetSecurityLimitsForTests()
    mockTwoFactorVerify.mockResolvedValue({ valid: false })
    mockUpdateMany.mockResolvedValueOnce({ data: null, affected: 1 })
    const okRecovery = await handler(
      makeReq({ params: { id: USER_ID }, body: { recoveryCode: codes[0] } }),
      makeRes(),
    )
    expect(okRecovery).toEqual({ statusCode: 200, body: { props: { id: USER_ID } } })

    // 6. User with twoFactorEnabled: false -> deletes cleanly without requiring a code
    mockFindById.mockResolvedValueOnce({ id: USER_ID, username: 'alice', twoFactorEnabled: false })
    const okNo2fa = await handler(makeReq({ params: { id: USER_ID }, body: {} }), makeRes())
    expect(okNo2fa).toEqual({ statusCode: 200, body: { props: { id: USER_ID } } })

    invalidateSpy.mockRestore()
  })
})
