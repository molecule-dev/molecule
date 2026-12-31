/**
 * Security-critical tests for user resource handlers.
 *
 * Covers: password validation, timing attack prevention, constant-time token comparison,
 * OAuth CSRF state validation, session invalidation on password change, and cookie security.
 */

import crypto from 'node:crypto'

import type { Mock } from 'vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted() ensures variables are available to hoisted vi.mock() factories.
// ---------------------------------------------------------------------------

const {
  mockGet,
  mockAnalyticsTrack,
  mockGetAnalytics,
  mockGetLogger,
  mockFindById,
  mockFindOne,
  mockUpdateById,
  mockUpdateMany,
  mockStoreCreate,
  mockT,
  mockCompare,
  mockHash,
  mockResourceCreate,
  mockResourceUpdate,
  mockSign,
  mockGetConfig,
  mockTwoFactorVerify,
} = vi.hoisted(() => {
  const mockAnalyticsTrack = vi.fn(() => ({ catch: vi.fn() }))
  return {
    mockGet: vi.fn(),
    mockAnalyticsTrack,
    mockGetAnalytics: vi.fn(() => ({
      track: mockAnalyticsTrack,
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
    mockStoreCreate: vi.fn(),
    mockT: vi.fn((key: string) => key),
    mockCompare: vi.fn(),
    mockHash: vi.fn(),
    mockResourceCreate: vi.fn(),
    mockResourceUpdate: vi.fn(),
    mockSign: vi.fn(() => 'mock-jwt-token'),
    // Config lookups answer a string (or the caller's fallback); the return type is widened
    // here so each test can mock whatever values its scenario reads.
    mockGetConfig: vi.fn((key: string): string | undefined => {
      if (key === 'NODE_ENV') return 'production'
      return undefined
    }),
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
  findOne: mockFindOne,
  updateById: mockUpdateById,
  updateMany: mockUpdateMany,
  create: mockStoreCreate,
}))

vi.mock('@molecule/api-two-factor', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  verify: mockTwoFactorVerify,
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
  update: vi.fn(() => mockResourceUpdate),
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

vi.mock('node:crypto', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  randomUUID: () => '00000000-0000-0000-0000-000000000001',
}))

// The avatar re-hoster does real DNS + HTTP — stub it to a deterministic
// data URI so the handler tests stay network-free.
vi.mock('../utilities/fetchAvatarDataUri.js', () => ({
  fetchAvatarDataUri: vi.fn(async () => 'data:image/png;base64,FETCHED'),
}))

// ---------------------------------------------------------------------------
// Imports under test (after mocks).
// ---------------------------------------------------------------------------

import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import * as authorization from '../authorization.js'
import { create } from '../handlers/create.js'
import { logIn } from '../handlers/logIn.js'
import { logInOAuth } from '../handlers/logInOAuth.js'
import { logout } from '../handlers/logout.js'
import { readSelf } from '../handlers/readSelf.js'
import { update } from '../handlers/update.js'
import { updatePassword } from '../handlers/updatePassword.js'
import { updatePlan } from '../handlers/updatePlan.js'
import { resetUserResourceHooks } from '../hooks.js'
import { MAX_AVATAR_LENGTH, MAX_BIO_LENGTH, propsSchema } from '../schema.js'
import { hashResetToken } from '../utilities/hashResetToken.js'
import { resetSecurityLimitsForTests } from '../utilities/securityLimits.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const testResource = { name: 'User', tableName: 'users', schema: propsSchema }

const makeReq = (overrides: Record<string, unknown> = {}): MoleculeRequest => ({
  body: {},
  params: {} as Record<string, string>,
  query: {},
  headers: {},
  cookies: {} as Record<string, string>,
  ...overrides,
})

/** A response double whose cookie mock the tests inspect. */
type Res = Omit<MoleculeResponse, 'cookie'> & {
  cookie: Mock<MoleculeResponse['cookie']>
  clearCookie: Mock<(name: string, options?: Record<string, unknown>) => void>
}

const makeRes = (): Res => ({
  status: vi.fn(function (this: Res) {
    return this
  }),
  json: vi.fn(),
  send: vi.fn(),
  end: vi.fn(),
  set: vi.fn(),
  setHeader: vi.fn(),
  cookie: vi.fn<MoleculeResponse['cookie']>(),
  clearCookie: vi.fn<(name: string, options?: Record<string, unknown>) => void>(),
  write: vi.fn(),
  locals: {} as Record<string, unknown>,
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks()
  resetSecurityLimitsForTests()
  resetUserResourceHooks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ===== 1. Password length validation (create.ts) ===========================

describe('create handler — password validation', () => {
  const handler = create(testResource)

  it('should return 400 when password is shorter than 8 characters', async () => {
    mockFindOne.mockResolvedValue(null)
    const req = makeReq({ body: { username: 'testuser', password: 'short' } })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 400,
        body: expect.objectContaining({ errorKey: 'user.error.passwordTooShort' }),
      }),
    )
  })

  it('should return 400 when password exceeds 1024 characters', async () => {
    mockFindOne.mockResolvedValue(null)
    const longPassword = 'a'.repeat(1025)
    const req = makeReq({ body: { username: 'testuser', password: longPassword } })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 400,
        body: expect.objectContaining({ errorKey: 'user.error.passwordTooLong' }),
      }),
    )
  })

  it('should pass validation for password of exactly 8 characters', async () => {
    mockFindOne.mockResolvedValue(null)
    mockHash.mockResolvedValue('hashed-password')
    mockStoreCreate.mockResolvedValue({ affected: 1 })
    mockResourceCreate.mockResolvedValue({
      statusCode: 201,
      body: { props: { id: '00000000-0000-0000-0000-000000000001', username: 'testuser' } },
    })
    mockGet.mockReturnValue({
      createOrUpdate: vi.fn().mockResolvedValue('device-id'),
    })

    const req = makeReq({ body: { username: 'testuser', password: 'exactly8' } })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    // Should not have returned a 400 — password validation passed.
    expect(result).toBeTruthy()
    expect(result!.statusCode).not.toBe(400)
  })

  it('should pass validation for password of exactly 1024 characters', async () => {
    mockFindOne.mockResolvedValue(null)
    mockHash.mockResolvedValue('hashed-password')
    mockStoreCreate.mockResolvedValue({ affected: 1 })
    mockResourceCreate.mockResolvedValue({
      statusCode: 201,
      body: { props: { id: '00000000-0000-0000-0000-000000000001', username: 'testuser' } },
    })
    mockGet.mockReturnValue({
      createOrUpdate: vi.fn().mockResolvedValue('device-id'),
    })

    const req = makeReq({ body: { username: 'testuser', password: 'a'.repeat(1024) } })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result).toBeTruthy()
    expect(result!.statusCode).not.toBe(400)
  })

  it('should return 400 when password is missing', async () => {
    const req = makeReq({ body: { username: 'testuser' } })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 400,
        body: expect.objectContaining({ errorKey: 'user.error.passwordRequired' }),
      }),
    )
  })
})

describe('create handler — username and body shape', () => {
  const handler = create(testResource)

  it('stores a username with dots, hyphens and underscores exactly as sent', async () => {
    mockFindOne.mockResolvedValue(null)
    mockHash.mockResolvedValue('hashed-password')
    mockStoreCreate.mockResolvedValue({ affected: 1 })
    mockResourceCreate.mockResolvedValue({
      statusCode: 201,
      body: { props: { id: '00000000-0000-0000-0000-000000000001', username: 'art_x.y-1' } },
    })
    mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })

    const req = makeReq({ body: { username: 'art_x.y-1', password: 'password1' } })
    await handler(req as MoleculeRequest, makeRes() as MoleculeResponse)

    expect(mockResourceCreate.mock.calls.at(-1)?.[0]).toMatchObject({
      props: expect.objectContaining({ username: 'art_x.y-1' }),
    })
  })

  it('refuses a username with other characters instead of rewriting it', async () => {
    const req = makeReq({ body: { username: 'jane doe!', password: 'password1' } })
    const result = await handler(req as MoleculeRequest, makeRes() as MoleculeResponse)

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 400,
        body: expect.objectContaining({ errorKey: 'user.error.usernameInvalid' }),
      }),
    )
  })

  it('names a body nested under user instead of answering password required', async () => {
    const req = makeReq({
      body: { user: { username: 'jane', email: 'j@example.com', password: 'password1' } },
    })
    const result = await handler(req as MoleculeRequest, makeRes() as MoleculeResponse)

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 400,
        body: expect.objectContaining({ errorKey: 'user.error.bodyNestedUnderUser' }),
      }),
    )
  })
})

// ===== 1b. Privileged-field mass-assignment prevention (create.ts) =========

describe('create handler — privileged field mass-assignment prevention (P2E-1)', () => {
  const handler = create(testResource)

  it('ignores planKey/planExpiresAt/planAutoRenews/emailVerified/oauth*/twoFactorEnabled from the signup body', async () => {
    mockFindOne.mockResolvedValue(null)
    mockHash.mockResolvedValue('hashed-password')
    mockStoreCreate.mockResolvedValue({ affected: 1 })
    mockResourceCreate.mockResolvedValue({
      statusCode: 201,
      body: { props: { id: '00000000-0000-0000-0000-000000000001', username: 'attacker' } },
    })
    mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })

    const req = makeReq({
      body: {
        username: 'attacker',
        password: 'password123',
        email: 'attacker@example.com',
        // Privileged columns an attacker would attempt to inject:
        planKey: 'pro',
        planExpiresAt: '2099-01-01T00:00:00.000Z',
        planAutoRenews: true,
        emailVerified: true,
        oauthServer: 'google',
        oauthId: 'victim-google-sub',
        oauthData: { sub: 'victim-google-sub' },
        twoFactorEnabled: true,
      },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(201)
    expect(mockResourceCreate).toHaveBeenCalledTimes(1)
    const passedProps = (
      mockResourceCreate.mock.calls[0]?.[0] as { props: Record<string, unknown> }
    ).props
    // Allow-listed signup fields survive.
    expect(passedProps).toMatchObject({ username: 'attacker', email: 'attacker@example.com' })
    // Privileged fields must NOT be writable from a signup body.
    for (const key of [
      'planKey',
      'planExpiresAt',
      'planAutoRenews',
      'emailVerified',
      'oauthServer',
      'oauthId',
      'oauthData',
      'twoFactorEnabled',
    ]) {
      expect(passedProps).not.toHaveProperty(key)
    }
  })
})

// ===== 2. Password length validation (updatePassword.ts) ===================

describe('updatePassword handler — password validation', () => {
  const handler = updatePassword(testResource)

  it('should return 400 when new password is shorter than 8 characters', async () => {
    const req = makeReq({
      params: { id: 'user-id' },
      body: { currentPassword: 'oldPassword123', newPassword: 'short' },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 400,
        body: expect.objectContaining({ errorKey: 'user.error.passwordTooShort' }),
      }),
    )
  })

  it('should return 400 when new password exceeds 1024 characters', async () => {
    const req = makeReq({
      params: { id: 'user-id' },
      body: { currentPassword: 'oldPassword123', newPassword: 'a'.repeat(1025) },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 400,
        body: expect.objectContaining({ errorKey: 'user.error.passwordTooLong' }),
      }),
    )
  })

  it('should pass validation for new password of exactly 8 characters', async () => {
    mockFindById.mockResolvedValue({ id: 'user-id', passwordHash: 'old-hash' })
    mockCompare.mockResolvedValue(true)
    mockHash.mockResolvedValue('new-hash')
    mockUpdateById.mockResolvedValue({ affected: 1 })
    mockGet.mockReturnValue({ deleteByUserId: vi.fn().mockResolvedValue(undefined) })

    const req = makeReq({
      params: { id: 'user-id' },
      body: { currentPassword: 'oldPassword123', newPassword: 'exactly8' },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toBeTruthy()
    expect(result!.statusCode).not.toBe(400)
  })

  it('should pass validation for new password of exactly 1024 characters', async () => {
    mockFindById.mockResolvedValue({ id: 'user-id', passwordHash: 'old-hash' })
    mockCompare.mockResolvedValue(true)
    mockHash.mockResolvedValue('new-hash')
    mockUpdateById.mockResolvedValue({ affected: 1 })
    mockGet.mockReturnValue({ deleteByUserId: vi.fn().mockResolvedValue(undefined) })

    const req = makeReq({
      params: { id: 'user-id' },
      body: { currentPassword: 'oldPassword123', newPassword: 'a'.repeat(1024) },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toBeTruthy()
    expect(result!.statusCode).not.toBe(400)
  })

  it('should return 400 when new password is missing', async () => {
    const req = makeReq({
      params: { id: 'user-id' },
      body: { currentPassword: 'oldPassword123' },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 400,
        body: expect.objectContaining({ errorKey: 'user.error.newPasswordRequired' }),
      }),
    )
  })
})

// ===== 3. Dummy bcrypt compare on user-not-found (logIn.ts) ================

describe('logIn handler — timing attack prevention', () => {
  const handler = logIn(testResource)

  // A real, structurally valid cost-12 bcrypt hash: exactly 53 chars after the
  // `$2b$12$` cost prefix (22-char salt + 31-char digest). The bond's hash() is
  // mocked to return this; the not-found path must forward THIS to compare(), not
  // a hardcoded/off-by-one literal that would make compare() short-circuit.
  const VALID_DUMMY_HASH = '$2b$12$abcdefghijklmnopqrstuuMxsML64WyMyU3hT9b1lYBVi8r4sZ5Hi'
  // The exact malformed literal the broken implementation used (54 zeros after the
  // cost prefix) — compare() returns false in ~0ms against it, no KDF run.
  const MALFORMED_LITERAL = '$2b$12$000000000000000000000000000000000000000000000000000000'

  it('should run the real KDF via the bond (hash + compare) when user is not found, NOT a malformed literal', async () => {
    mockFindOne.mockResolvedValue(null)
    mockHash.mockResolvedValue(VALID_DUMMY_HASH)
    mockCompare.mockResolvedValue(false)

    const req = makeReq({
      body: { username: 'nonexistent', password: 'somepassword' },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
    // The dummy hash must be derived from the bond's hash() (honoring SALT_ROUNDS),
    // so it is a real, correctly-costed hash — not a hardcoded off-by-one literal.
    expect(mockHash).toHaveBeenCalled()
    // The KDF must actually run: compare() is invoked with the bond-produced hash.
    expect(mockCompare).toHaveBeenCalledTimes(1)
    expect(mockCompare).toHaveBeenCalledWith('somepassword', VALID_DUMMY_HASH)
    // Regression guard: never the malformed 54-char literal that short-circuits.
    expect(mockCompare).not.toHaveBeenCalledWith('somepassword', MALFORMED_LITERAL)
    // The forwarded hash is structurally valid: exactly 53 chars after `$2b$12$`.
    const [, forwardedHash] = mockCompare.mock.calls[0] as [string, string]
    expect(forwardedHash.slice('$2b$12$'.length)).toHaveLength(53)
  })

  it('should NOT call compare() when user is not found and no password provided', async () => {
    mockFindOne.mockResolvedValue(null)

    const req = makeReq({
      body: { username: 'nonexistent' },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
    expect(mockCompare).not.toHaveBeenCalled()
  })

  it('should still return 403 even if dummy compare throws', async () => {
    mockFindOne.mockResolvedValue(null)
    mockCompare.mockRejectedValue(new Error('bcrypt internal error'))

    const req = makeReq({
      body: { username: 'nonexistent', password: 'somepassword' },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
    expect(result?.body).toMatchObject({ errorKey: 'user.error.invalidCredentials' })
  })
})

describe('logIn handler — email normalization', () => {
  const handler = logIn(testResource)

  it('looks up a mixed-case email by its normalized (lowercased) form', async () => {
    // Signup stores emails lowercased; a raw mixed-case lookup would never match
    // the stored value, locking the user out of their own account.
    mockFindOne.mockResolvedValue(null)
    const req = makeReq({ body: { email: 'User@Example.COM', password: 'x' } })
    const res = makeRes()

    await handler(req as MoleculeRequest, res as MoleculeResponse)

    const emailCall = mockFindOne.mock.calls.find(
      (c) =>
        Array.isArray(c?.[1]) &&
        (c[1] as Array<{ field: string }>).some((cc) => cc.field === 'email'),
    )
    expect(emailCall).toBeDefined()
    const emailCond = (emailCall![1] as Array<{ field: string; value: unknown }>).find(
      (cc) => cc.field === 'email',
    )
    expect(emailCond?.value).toBe('user@example.com')
  })
})

// ===== 4. Constant-time token comparison (logIn.ts) ========================

describe('logIn handler — password reset token', () => {
  const handler = logIn(testResource)
  const userId = 'user-123'
  const resetToken = 'secure-reset-token-value-abc123'
  // The client sends the RAW token; the DB stores sha256(token). Tests set up
  // the stored (hashed) value and pass the raw token in the request body.
  const storedResetToken = hashResetToken(resetToken)

  beforeEach(() => {
    // Spy on crypto.timingSafeEqual to verify it is called.
    vi.spyOn(crypto, 'timingSafeEqual')
  })

  it('should use crypto.timingSafeEqual for reset token comparison', async () => {
    const now = Date.now()
    mockFindOne.mockResolvedValue({ id: userId, username: 'testuser' })
    mockFindById.mockResolvedValue({
      id: userId,
      passwordResetToken: storedResetToken,
      passwordResetTokenAt: new Date(now - 1000 * 60 * 5).toISOString(), // 5 min ago
    })
    mockUpdateById.mockResolvedValue({ affected: 1 })
    mockGet.mockReturnValue({
      createOrUpdate: vi.fn().mockResolvedValue('device-id'),
    })

    const req = makeReq({
      body: { username: 'testuser', passwordResetToken: resetToken },
    })
    const res = makeRes()

    await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(crypto.timingSafeEqual).toHaveBeenCalledTimes(1)
  })

  it('should consume the reset token BEFORE granting authentication, WHERE-guarded on the verified value', async () => {
    const now = Date.now()
    const callOrder: string[] = []

    mockFindOne.mockResolvedValue({ id: userId, username: 'testuser' })
    mockFindById.mockResolvedValue({
      id: userId,
      passwordResetToken: storedResetToken,
      passwordResetTokenAt: new Date(now - 1000 * 60 * 5).toISOString(),
    })
    mockUpdateMany.mockImplementation(async () => {
      callOrder.push('updateMany')
      return { data: null, affected: 1 }
    })
    mockGet.mockReturnValue({
      createOrUpdate: vi.fn().mockImplementation(async () => {
        callOrder.push('createOrUpdate')
        return 'device-id'
      }),
    })

    vi.spyOn(authorization, 'setAsync').mockImplementation(async (_req, _res, _session) => {
      callOrder.push('authorization.setAsync')
      return 'mock-jwt-token'
    })

    const req = makeReq({
      body: { username: 'testuser', passwordResetToken: resetToken },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(200)
    // The guarded consume must happen BEFORE authorization.set (grant auth).
    const clearIndex = callOrder.indexOf('updateMany')
    const authIndex = callOrder.indexOf('authorization.setAsync')
    expect(clearIndex).toBeGreaterThanOrEqual(0)
    expect(authIndex).toBeGreaterThanOrEqual(0)
    expect(clearIndex).toBeLessThan(authIndex)

    // The clear is WHERE-guarded on the token value that was just verified, so
    // only ONE concurrent request holding the token can ever match a row.
    expect(mockUpdateMany).toHaveBeenCalledWith(
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: userId },
        { field: 'passwordResetToken', operator: '=', value: storedResetToken },
      ],
      { passwordResetToken: null, passwordResetTokenAt: null },
    )
  })

  it('refuses authentication when the guarded consume matches no row — another request spent the token first', async () => {
    const now = Date.now()
    mockFindOne.mockResolvedValue({ id: userId, username: 'testuser' })
    mockFindById.mockResolvedValue({
      id: userId,
      passwordResetToken: storedResetToken,
      passwordResetTokenAt: new Date(now - 1000 * 60 * 5).toISOString(),
    })
    // The WHERE-guarded UPDATE matched nothing: a concurrent request already
    // flipped the stored token to NULL between this request's read and write.
    // Pre-fix the unconditional clear "succeeded" and BOTH requests got in.
    mockUpdateMany.mockResolvedValue({ data: null, affected: 0 })

    const req = makeReq({
      body: { username: 'testuser', passwordResetToken: resetToken },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
    expect(result?.body).toMatchObject({ errorKey: 'user.error.invalidCredentials' })
    // No session was minted for the loser of the race.
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('should reject expired reset tokens (older than 1 hour)', async () => {
    const now = Date.now()
    mockFindOne.mockResolvedValue({ id: userId, username: 'testuser' })
    mockFindById.mockResolvedValue({
      id: userId,
      passwordResetToken: storedResetToken,
      passwordResetTokenAt: new Date(now - 1000 * 60 * 61).toISOString(), // 61 min ago
    })

    const req = makeReq({
      body: { username: 'testuser', passwordResetToken: resetToken },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
    expect(result?.body).toMatchObject({ errorKey: 'user.error.invalidCredentials' })
  })

  it('should reject mismatched reset tokens', async () => {
    const now = Date.now()
    mockFindOne.mockResolvedValue({ id: userId, username: 'testuser' })
    mockFindById.mockResolvedValue({
      id: userId,
      passwordResetToken: storedResetToken,
      passwordResetTokenAt: new Date(now - 1000 * 60 * 5).toISOString(),
    })

    const req = makeReq({
      body: { username: 'testuser', passwordResetToken: 'wrong-token-different-length!' },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
  })
})

// ===== 4b. Single-use consumption must be ATOMIC (logIn.ts) ==================
//
// Both the reset token and the 2FA time step were previously consumed with an
// unconditional write after a read-check — two concurrent requests holding the
// same token/code both passed the check, both wrote, and both minted sessions.

describe('logIn handler — 2FA replay guard is atomic', () => {
  const handler = logIn(testResource)
  const userId = 'user-2fa'
  const CONSUMED_STEP = 4242

  /** Wire mocks for a 2FA-enabled user whose password is correct. */
  function setUp2fa(secrets: Record<string, unknown>): void {
    mockFindOne.mockResolvedValue({ id: userId, username: 'twofauser', twoFactorEnabled: true })
    mockFindById.mockResolvedValue({ id: userId, passwordHash: 'hash', ...secrets })
    mockCompare.mockResolvedValue(true)
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: CONSUMED_STEP })
    mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })
  }

  it('persists the consumed step with a WHERE-guarded update (stored step < consumed step)', async () => {
    setUp2fa({ twoFactorSecret: 'SECRET', lastTwoFactorTimeStep: CONSUMED_STEP - 1 })
    mockUpdateMany.mockResolvedValue({ data: null, affected: 1 })

    const req = makeReq({
      body: { username: 'twofauser', password: 'correct', twoFactorToken: '123456' },
    })
    const result = await handler(req as MoleculeRequest, makeRes())

    expect(mockTwoFactorVerify).toHaveBeenCalledWith(
      expect.objectContaining({ token: '123456', afterTimeStep: CONSUMED_STEP - 1 }),
    )
    expect(mockUpdateMany).toHaveBeenCalledWith(
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: userId },
        { field: 'lastTwoFactorTimeStep', operator: '<', value: CONSUMED_STEP },
      ],
      { lastTwoFactorTimeStep: CONSUMED_STEP },
    )
    expect(result?.statusCode).toBe(200)
  })

  it('refuses the login when the guarded write matches no row — the same code was replayed concurrently', async () => {
    setUp2fa({ twoFactorSecret: 'SECRET', lastTwoFactorTimeStep: CONSUMED_STEP - 1 })
    // Both concurrent logins read the stale step, both pass verify() for the
    // same code; the winner already wrote CONSUMED_STEP, so the loser's
    // `stored < CONSUMED_STEP` matches nothing (affected 0). Pre-fix the
    // unconditional write "succeeded" and BOTH sessions were minted.
    mockUpdateMany.mockResolvedValue({ data: null, affected: 0 })

    const req = makeReq({
      body: { username: 'twofauser', password: 'correct', twoFactorToken: '123456' },
    })
    const result = await handler(req as MoleculeRequest, makeRes())

    expect(result?.statusCode).toBe(403)
    expect(result?.body).toMatchObject({ errorKey: 'user.error.invalidTwoFactorToken' })
    // No session minted for the replay.
    expect(mockGet).not.toHaveBeenCalledWith('device')
  })

  it('a first 2FA login (NULL stored step) consumes via is_null, not a < comparison', async () => {
    setUp2fa({ twoFactorSecret: 'SECRET' }) // no lastTwoFactorTimeStep → NULL
    mockUpdateMany.mockResolvedValue({ data: null, affected: 1 })

    const req = makeReq({
      body: { username: 'twofauser', password: 'correct', twoFactorToken: '123456' },
    })
    const result = await handler(req as MoleculeRequest, makeRes())

    expect(mockUpdateMany).toHaveBeenCalledWith(
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: userId },
        { field: 'lastTwoFactorTimeStep', operator: 'is_null' },
      ],
      { lastTwoFactorTimeStep: CONSUMED_STEP },
    )
    expect(result?.statusCode).toBe(200)
  })
})

// ===== 5. OAuth CSRF state validation (logInOAuth.ts) ======================

describe('logInOAuth handler — CSRF state validation', () => {
  const handler = logInOAuth(testResource)

  it('should return 403 when state param is present but cookie state is missing', async () => {
    const req = makeReq({
      body: { server: 'google', code: 'auth-code', state: 'random-state-abc' },
      cookies: {},
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
    expect(result?.body?.errorKey).toBe('user.error.oauthStateMismatch')
  })

  it('should return 403 when state param does not match cookie state', async () => {
    const req = makeReq({
      body: { server: 'google', code: 'auth-code', state: 'request-state' },
      cookies: { oauth_state: 'different-cookie-state' },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
    expect(result?.body?.errorKey).toBe('user.error.oauthStateMismatch')
  })

  it('rejects an OAuth state cookie parsed as a JSON object', async () => {
    const req = makeReq({
      body: { server: 'google', code: 'auth-code', state: 'expected' },
      cookies: { '__Host-oauth_state': { state: 'expected' }, oauth_state: { state: 'expected' } },
    })
    const res = makeRes()
    const result = await handler(req, res)
    expect(result?.statusCode).toBe(403)
    expect(result?.body?.errorKey).toBe('user.error.oauthStateMismatch')
    expect(res.clearCookie).toHaveBeenCalledWith('oauth_state', { path: '/' })
  })

  it('should clear the state cookie after successful validation', async () => {
    const stateValue = 'matching-state-value'

    // Mock the OAuth provider verify call.
    const mockOAuthProvider = {
      verify: vi.fn().mockResolvedValue({
        oauthServer: 'google',
        oauthId: 'google-user-123',
        username: 'googleuser',
        name: 'Google User',
        email: 'google@example.com',
        oauthData: {},
      }),
    }
    mockGet.mockImplementation((category: string) => {
      if (category === 'oauth') return mockOAuthProvider
      if (category === 'device') return { createOrUpdate: vi.fn().mockResolvedValue('device-id') }
      return null
    })
    mockFindOne.mockResolvedValue({
      id: 'existing-user-id',
      username: 'googleuser',
      oauthServer: 'google',
      oauthId: 'google-user-123',
    })
    mockUpdateById.mockResolvedValue({ affected: 1 })

    vi.spyOn(authorization, 'setAsync').mockImplementation(
      async (_req, _res, _session) => 'mock-jwt-token',
    )

    const req = makeReq({
      body: { server: 'google', code: 'auth-code', state: stateValue },
      // In production (mocked NODE_ENV) the state cookie is `__Host-`-prefixed and the
      // plain name is NOT accepted (C4-1 — no toss fallback), so the legit cookie must
      // be under the prefixed name.
      cookies: { '__Host-oauth_state': stateValue },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(200)
    // Verify that clearCookie was called for the state cookie (both names are cleared).
    expect(res.clearCookie).toHaveBeenCalledWith('oauth_state', { path: '/' })
    // The `__Host-` clear now routes through getAuthCookieOptions() so it matches
    // the SET (prod: Secure + Lax + Path=/; preview: + None + Partitioned).
    expect(res.clearCookie).toHaveBeenCalledWith(
      '__Host-oauth_state',
      expect.objectContaining({ secure: true, sameSite: 'lax', path: '/' }),
    )
    expect(res.clearCookie).toHaveBeenCalledWith(
      '__Host-oauth_provider',
      expect.objectContaining({ secure: true, sameSite: 'lax', path: '/' }),
    )
    expect(res.clearCookie).toHaveBeenCalledWith(
      'mol_oauth_provider',
      expect.objectContaining({ secure: true, sameSite: 'lax', path: '/' }),
    )
  })

  it('tracks user.login_failed with reason oauth_state_mismatch on state failure', async () => {
    const req = makeReq({
      body: { server: 'apple', code: 'auth-code', state: 'bad-state' },
      cookies: { '__Host-oauth_state': 'expected-state', '__Host-oauth_provider': 'apple' },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
    expect(result?.body?.errorKey).toBe('user.error.oauthStateMismatch')
    expect(mockAnalyticsTrack).toHaveBeenCalledWith({
      name: 'user.login_failed',
      properties: { reason: 'oauth_state_mismatch', provider: 'apple' },
    })
    expect(res.clearCookie).toHaveBeenCalledWith(
      '__Host-oauth_provider',
      expect.objectContaining({ secure: true, sameSite: 'lax', path: '/' }),
    )
    expect(res.clearCookie).toHaveBeenCalledWith(
      'mol_oauth_provider',
      expect.objectContaining({ secure: true, sameSite: 'lax', path: '/' }),
    )
  })

  it('falls back to the httpOnly oauth_provider cookie when body.server is omitted and rejects mismatches', async () => {
    const stateValue = 'matching-state-apple'
    const mockOAuthProvider = {
      verify: vi.fn().mockResolvedValue({
        oauthServer: 'apple',
        oauthId: 'apple-user-123',
        username: 'appleuser',
        email: 'apple@example.com',
        oauthData: {},
      }),
    }
    mockGet.mockImplementation((category: string, name?: string) => {
      if (category === 'oauth' && name === 'apple') return mockOAuthProvider
      if (category === 'device') return { createOrUpdate: vi.fn().mockResolvedValue('device-id') }
      return null
    })
    mockFindOne.mockResolvedValue({
      id: 'existing-apple-user',
      username: 'appleuser',
      oauthServer: 'apple',
      oauthId: 'apple-user-123',
    })
    mockUpdateById.mockResolvedValue({ affected: 1 })
    vi.spyOn(authorization, 'setAsync').mockImplementation(async () => 'mock-jwt-token')

    // Missing body.server: resolves from httpOnly __Host-oauth_provider cookie.
    const okRes = makeRes()
    const okResult = await handler(
      makeReq({
        body: { code: 'auth-code', state: stateValue },
        cookies: { '__Host-oauth_state': stateValue, '__Host-oauth_provider': 'apple' },
      }) as MoleculeRequest,
      okRes as MoleculeResponse,
    )
    expect(okResult?.statusCode).toBe(200)
    expect(mockOAuthProvider.verify).toHaveBeenCalledTimes(1)

    // Mismatched body.server vs httpOnly __Host-oauth_provider: rejected 403.
    const badRes = makeRes()
    const badResult = await handler(
      makeReq({
        body: { server: 'google', code: 'auth-code', state: stateValue },
        cookies: { '__Host-oauth_state': stateValue, '__Host-oauth_provider': 'apple' },
      }) as MoleculeRequest,
      badRes as MoleculeResponse,
    )
    expect(badResult?.statusCode).toBe(403)
    expect(badResult?.body?.errorKey).toBe('user.error.oauthStateMismatch')
    expect(mockOAuthProvider.verify).toHaveBeenCalledTimes(1)
  })

  it('uses the PKCE verifier from the httpOnly cookie, NEVER the request body, and clears it [M1-1]', async () => {
    // Authorization-code-injection guard: the per-session code_verifier lives in an
    // httpOnly cookie set at OAuth initiation. logInOAuth must redeem the code with the
    // COOKIE verifier (bound to the session that started the flow), never an attacker-
    // supplied body.codeVerifier. With a real per-session S256 challenge, an injected
    // victim code can't be redeemed because the attacker can't produce the matching verifier.
    const stateValue = 'matching-state-value'
    const sessionVerifier = 'session-secret-verifier-from-cookie'
    const mockOAuthProvider = {
      verify: vi.fn().mockResolvedValue({
        oauthServer: 'google',
        oauthId: 'google-user-123',
        username: 'googleuser',
        email: 'google@example.com',
        oauthData: {},
      }),
    }
    mockGet.mockImplementation((category: string) => {
      if (category === 'oauth') return mockOAuthProvider
      if (category === 'device') return { createOrUpdate: vi.fn().mockResolvedValue('device-id') }
      return null
    })
    mockFindOne.mockResolvedValue({
      id: 'existing-user-id',
      username: 'googleuser',
      oauthServer: 'google',
      oauthId: 'google-user-123',
    })
    mockUpdateById.mockResolvedValue({ affected: 1 })
    vi.spyOn(authorization, 'setAsync').mockImplementation(
      async (_req, _res, _session) => 'mock-jwt-token',
    )

    const req = makeReq({
      body: {
        server: 'google',
        code: 'auth-code',
        state: stateValue,
        codeVerifier: 'attacker-body-value', // must be IGNORED in favor of the cookie
      },
      cookies: { '__Host-oauth_state': stateValue, '__Host-oauth_verifier': sessionVerifier },
    })
    const res = makeRes()

    await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(mockOAuthProvider.verify).toHaveBeenCalledTimes(1)
    const callArgs = mockOAuthProvider.verify.mock.calls[0]
    expect(callArgs[0]).toBe('auth-code')
    expect(callArgs[1]).toBe(sessionVerifier) // cookie verifier, NOT 'attacker-body-value'
    expect(res.clearCookie).toHaveBeenCalledWith('oauth_verifier', { path: '/' }) // one-time use
    // Prefixed clear matches the SET attributes (getAuthCookieOptions) so the
    // deletion still hits the (possibly Partitioned) cookie jar.
    expect(res.clearCookie).toHaveBeenCalledWith(
      '__Host-oauth_verifier',
      expect.objectContaining({ secure: true, sameSite: 'lax', path: '/' }),
    )
  })

  it('rejects a TOSSED plain oauth_state cookie in production — no plain fallback [C4-1]', async () => {
    // A sibling *.molecule.dev preview can toss a `.molecule.dev`-scoped PLAIN
    // oauth_state cookie; the attacker controls both it and body.state. In prod the
    // verifier must read ONLY `__Host-oauth_state` (untossable), so this must 403.
    const tossed = 'attacker-tossed-state'
    const req = makeReq({
      body: { server: 'google', code: 'auth-code', state: tossed },
      cookies: { oauth_state: tossed },
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
  })

  it('should return 403 when state param is ABSENT — state validation is mandatory (login-CSRF)', async () => {
    // A forged cross-site callback that simply omits `state` must NOT bypass the
    // check. This is the login-CSRF / session-fixation regression: previously
    // `if (body.state)` made validation opt-in for the attacker.
    const mockOAuthProvider = {
      verify: vi.fn().mockResolvedValue({
        oauthServer: 'github',
        oauthId: 'github-user-456',
        username: 'githubuser',
        oauthData: {},
      }),
    }
    mockGet.mockImplementation((category: string) => {
      if (category === 'oauth') return mockOAuthProvider
      if (category === 'device') return { createOrUpdate: vi.fn().mockResolvedValue('device-id') }
      return null
    })

    const req = makeReq({
      body: { server: 'github', code: 'auth-code' },
      cookies: {},
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(403)
    expect(result?.body?.errorKey).toBe('user.error.oauthStateMismatch')
    // The attacker's code must never be exchanged when state is missing.
    expect(mockOAuthProvider.verify).not.toHaveBeenCalled()
  })

  it('allows opt-out via OAUTH_REQUIRE_STATE=false (state not required)', async () => {
    mockGetConfig.mockImplementation((key: string) => {
      if (key === 'OAUTH_REQUIRE_STATE') return 'false'
      if (key === 'NODE_ENV') return 'production'
      return undefined
    })

    const mockOAuthProvider = {
      verify: vi.fn().mockResolvedValue({
        oauthServer: 'github',
        oauthId: 'github-user-456',
        username: 'githubuser',
        oauthData: {},
      }),
    }
    mockGet.mockImplementation((category: string) => {
      if (category === 'oauth') return mockOAuthProvider
      if (category === 'device') return { createOrUpdate: vi.fn().mockResolvedValue('device-id') }
      return null
    })
    mockFindOne.mockResolvedValue({
      id: 'existing-user-id',
      username: 'githubuser',
      oauthServer: 'github',
      oauthId: 'github-user-456',
    })
    mockUpdateById.mockResolvedValue({ affected: 1 })

    vi.spyOn(authorization, 'setAsync').mockImplementation(
      async (_req, _res, _session) => 'mock-jwt-token',
    )

    const req = makeReq({
      body: { server: 'github', code: 'auth-code' },
      cookies: {},
    })
    const res = makeRes()

    const result = await handler(req as MoleculeRequest, res as MoleculeResponse)

    expect(result?.statusCode).toBe(200)

    // Restore the default config implementation so the opt-out does not leak
    // into other tests (clearAllMocks does not reset implementations).
    mockGetConfig.mockImplementation((key: string) =>
      key === 'NODE_ENV' ? 'production' : undefined,
    )
  })
})

// ===== 5b. OAuth email-collision account-takeover guard (logInOAuth.ts) =====

describe('logInOAuth handler — email-collision account-takeover guard', () => {
  const handler = logInOAuth(testResource)
  const oauthProviderFor = (email?: string) => ({
    verify: vi.fn().mockResolvedValue({
      oauthServer: 'google',
      oauthId: 'new-google-id',
      username: 'newuser',
      name: 'New User',
      email,
      oauthData: {},
    }),
  })
  const wireGet = (provider: unknown) =>
    mockGet.mockImplementation((category: string) => {
      if (category === 'oauth') return provider
      if (category === 'device') return { createOrUpdate: vi.fn().mockResolvedValue('device-id') }
      return null
    })

  beforeEach(() => {
    // These tests exercise post-auth collision logic, not CSRF — opt out of the
    // mandatory state gate so the requests don't need a state+cookie pair.
    mockGetConfig.mockImplementation((key: string) =>
      key === 'OAUTH_REQUIRE_STATE' ? 'false' : key === 'NODE_ENV' ? 'production' : undefined,
    )
  })

  it('rejects with 409 when the OAuth email already belongs to another account', async () => {
    wireGet(oauthProviderFor('taken@example.com'))
    // 1st findOne (oauthServer+oauthId) → no match; 2nd (email) → an existing account.
    mockFindOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'other-user-id', email: 'taken@example.com' })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(409)
    expect(result?.body?.errorKey).toBe('user.error.oauthEmailCollision')
    // Must NOT create a second account or auto-link the unverified email.
    expect(mockResourceCreate).not.toHaveBeenCalled()
  })

  it('creates the account when the OAuth email is not already registered', async () => {
    wireGet(oauthProviderFor('fresh@example.com'))
    // No oauth match, no email collision, username free → all findOne → null.
    mockFindOne.mockResolvedValue(null)
    mockResourceCreate.mockResolvedValue({
      statusCode: 201,
      body: { props: { id: 'created-id', username: 'newuser', email: 'fresh@example.com' } },
    })
    mockStoreCreate.mockResolvedValue({ affected: 1 })
    vi.spyOn(authorization, 'setAsync').mockImplementation(async () => 'mock-jwt-token')

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    expect(mockResourceCreate).toHaveBeenCalled()
  })

  it('refuses to issue a session via OAuth when the account has 2FA enabled (M4)', async () => {
    wireGet(oauthProviderFor('has2fa@example.com'))
    // OAuth (server+id) match → an existing account that turned on 2FA.
    mockFindOne.mockResolvedValueOnce({
      id: 'u-2fa',
      email: 'has2fa@example.com',
      twoFactorEnabled: true,
      oauthServer: 'google',
      oauthId: 'new-google-id',
    })
    const setSpy = vi
      .spyOn(authorization, 'setAsync')
      .mockImplementation(async () => 'mock-jwt-token')

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    // Fail CLOSED: no session, directed to complete 2FA via password sign-in.
    expect(result?.statusCode).toBe(403)
    expect(result?.body?.errorKey).toBe('user.error.twoFactorRequiresPassword')
    expect(result?.body?.twoFactorRequired).toBe(true)
    expect(setSpy).not.toHaveBeenCalled()
  })
})

// ===== 5b2. OAuth profile capture on account creation (logInOAuth.ts) =======

describe('logInOAuth handler — profile capture on account creation', () => {
  const handler = logInOAuth(testResource)

  const oauthProviderFor = (props: {
    name?: string
    bio?: string
    avatar?: string
    email?: string
  }) => ({
    verify: vi.fn().mockResolvedValue({
      oauthServer: 'google',
      oauthId: 'new-google-id',
      username: 'newuser',
      name: props.name,
      bio: props.bio,
      avatar: props.avatar,
      email: props.email,
      oauthData: {},
    }),
  })

  const wireGet = (provider: unknown) =>
    mockGet.mockImplementation((category: string) => {
      if (category === 'oauth') return provider
      if (category === 'device') return { createOrUpdate: vi.fn().mockResolvedValue('device-id') }
      return null
    })

  beforeEach(() => {
    mockGetConfig.mockImplementation((key: string) =>
      key === 'OAUTH_REQUIRE_STATE' ? 'false' : key === 'NODE_ENV' ? 'production' : undefined,
    )
    mockFindOne.mockResolvedValue(null)
    mockResourceCreate.mockResolvedValue({
      statusCode: 201,
      body: { props: { id: 'created-id', username: 'newuser' } },
    })
    mockStoreCreate.mockResolvedValue({ affected: 1 })
    vi.spyOn(authorization, 'setAsync').mockImplementation(async () => 'mock-jwt-token')
  })

  it('persists the provider display name, bio, and avatar on the created account', async () => {
    wireGet(
      oauthProviderFor({
        name: 'Real Name',
        bio: 'Building things.',
        avatar: 'https://example.com/photo.jpg',
        email: 'real@example.com',
      }),
    )

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    const { props } = mockResourceCreate.mock.calls[0]?.[0] as { props: Record<string, unknown> }
    expect(props.name).toBe('Real Name')
    expect(props.bio).toBe('Building things.')
    // The provider URL is fetched and re-hosted inline — the stored avatar is
    // a data URI, never a reference to the provider's domain.
    expect(props.avatar).toBe('data:image/png;base64,FETCHED')
  })

  it('falls back to the email local part when the provider sends no name (never the sanitized username)', async () => {
    wireGet(oauthProviderFor({ email: 'google@fullstacked.services' }))

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    const { props } = mockResourceCreate.mock.calls[0]?.[0] as { props: Record<string, unknown> }
    expect(props.name).toBe('google')
    expect(props.bio).toBeUndefined()
  })

  it('leaves the name unset when the provider sends neither a name nor an email', async () => {
    wireGet(oauthProviderFor({}))

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    const { props } = mockResourceCreate.mock.calls[0]?.[0] as { props: Record<string, unknown> }
    expect(props.name).toBeUndefined()
  })

  it('backfills a BLANK name/bio/avatar on login of an existing account, never overwriting set values', async () => {
    wireGet(
      oauthProviderFor({
        name: 'Real Name',
        bio: 'A short bio.',
        avatar: 'https://example.com/photo.jpg',
        email: 'real@example.com',
      }),
    )
    // OAuth (server+id) match → an existing account with no name/bio/avatar.
    mockFindOne.mockResolvedValueOnce({
      id: 'existing-id',
      username: 'realexamplecomgoogle',
      name: null,
      bio: null,
      avatar: null,
      oauthServer: 'google',
      oauthId: 'new-google-id',
    })
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    expect(mockResourceCreate).not.toHaveBeenCalled()
    expect(mockUpdateById).toHaveBeenCalledWith(
      'users',
      'existing-id',
      expect.objectContaining({
        name: 'Real Name',
        bio: 'A short bio.',
        avatar: 'data:image/png;base64,FETCHED',
      }),
    )
  })

  it('does not touch an existing name/bio/avatar the user already has', async () => {
    wireGet(
      oauthProviderFor({
        name: 'Provider Name',
        bio: 'Provider bio.',
        avatar: 'https://example.com/provider.jpg',
      }),
    )
    mockFindOne.mockResolvedValueOnce({
      id: 'existing-id',
      username: 'someuser',
      name: 'Chosen Name',
      bio: 'My own bio.',
      avatar: 'https://example.com/my-own.jpg',
      oauthServer: 'google',
      oauthId: 'new-google-id',
    })
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    const updateArgs = mockUpdateById.mock.calls[0]?.[2] as Record<string, unknown>
    expect(updateArgs.name).toBeUndefined()
    expect(updateArgs.bio).toBeUndefined()
    expect(updateArgs.avatar).toBeUndefined()
  })

  it('backfills a MISSING email from a provider-VERIFIED email on existing-account login', async () => {
    // The shape this exists for: accounts created while the provider bond
    // could not see the user's address (GitHub long exposed only the PUBLIC
    // profile email, null for most users) — the account has no email at all.
    wireGet({
      verify: vi.fn().mockResolvedValue({
        oauthServer: 'google',
        oauthId: 'existing-google-id',
        username: 'existinguser',
        email: 'real-owner@example.com',
        emailVerified: true,
        oauthData: {},
      }),
    })
    mockFindOne
      .mockResolvedValueOnce({
        id: 'existing-id',
        username: 'existinguser',
        oauthServer: 'google',
        oauthId: 'existing-google-id',
      })
      // Second lookup: the email-collision check for the backfill — free.
      .mockResolvedValueOnce(null)
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    const updateArgs = mockUpdateById.mock.calls[0]?.[2] as Record<string, unknown>
    expect(updateArgs.email).toBe('real-owner@example.com')
    expect(updateArgs.emailVerified).toBe(true)
    // The returned session payload reflects the backfill.
    expect((result?.body?.props as Record<string, unknown>).email).toBe('real-owner@example.com')
  })

  it('does NOT backfill the email when another account already holds it', async () => {
    wireGet({
      verify: vi.fn().mockResolvedValue({
        oauthServer: 'google',
        oauthId: 'existing-google-id',
        username: 'existinguser',
        email: 'taken@example.com',
        emailVerified: true,
        oauthData: {},
      }),
    })
    mockFindOne
      .mockResolvedValueOnce({
        id: 'existing-id',
        username: 'existinguser',
        oauthServer: 'google',
        oauthId: 'existing-google-id',
      })
      // The email-collision check finds a DIFFERENT account holding it.
      .mockResolvedValueOnce({ id: 'holder-id', username: 'someone-else' })
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    const updateArgs = mockUpdateById.mock.calls[0]?.[2] as Record<string, unknown>
    expect(updateArgs.email).toBeUndefined()
    expect(updateArgs.emailVerified).toBeUndefined()
  })

  it('does NOT backfill an UNverified provider email', async () => {
    wireGet({
      verify: vi.fn().mockResolvedValue({
        oauthServer: 'google',
        oauthId: 'existing-google-id',
        username: 'existinguser',
        email: 'unverified@example.com',
        emailVerified: false,
        oauthData: {},
      }),
    })
    mockFindOne.mockResolvedValueOnce({
      id: 'existing-id',
      username: 'existinguser',
      oauthServer: 'google',
      oauthId: 'existing-google-id',
    })
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    const updateArgs = mockUpdateById.mock.calls[0]?.[2] as Record<string, unknown>
    expect(updateArgs.email).toBeUndefined()
  })

  it('upgrades an existing UNverified email to verified when the provider verifies the SAME address', async () => {
    wireGet({
      verify: vi.fn().mockResolvedValue({
        oauthServer: 'google',
        oauthId: 'existing-google-id',
        username: 'existinguser',
        email: 'mine@example.com',
        emailVerified: true,
        oauthData: {},
      }),
    })
    mockFindOne.mockResolvedValueOnce({
      id: 'existing-id',
      username: 'existinguser',
      email: 'mine@example.com',
      emailVerified: false,
      oauthServer: 'google',
      oauthId: 'existing-google-id',
    })
    mockUpdateById.mockResolvedValue({ affected: 1 })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    const updateArgs = mockUpdateById.mock.calls[0]?.[2] as Record<string, unknown>
    expect(updateArgs.emailVerified).toBe(true)
    // The address itself is never rewritten by the upgrade path.
    expect(updateArgs.email).toBeUndefined()
  })
})

// ===== 5b. OAuth username derivation (logInOAuth.ts) ========================

describe('logInOAuth handler — username derivation on account creation', () => {
  const handler = logInOAuth(testResource)

  const wireGet = (username?: string, oauthId = '123456789') =>
    mockGet.mockImplementation((category: string) => {
      if (category === 'oauth') {
        return {
          verify: vi.fn().mockResolvedValue({
            oauthServer: 'github',
            oauthId,
            ...(username !== undefined ? { username } : {}),
            email: 'newuser@example.com',
            emailVerified: false,
            oauthData: {},
          }),
        }
      }
      if (category === 'device') return { createOrUpdate: vi.fn().mockResolvedValue('device-id') }
      return null
    })

  /** findOne that reports only the usernames in `taken` as existing rows. */
  const takenUsernames = (...taken: string[]) =>
    mockFindOne.mockImplementation(async (_table: string, filters: Array<{ value: unknown }>) => {
      const value = filters[0]?.value
      return taken.includes(value as string) ? { id: `holder-of-${value}` } : null
    })

  const createdUsername = (): string => {
    const calls = mockResourceCreate.mock.calls as Array<[{ props: { username: string } }, unknown]>
    const { props } = calls.at(-1)?.[0] ?? { props: { username: '' } }
    return props.username
  }

  const run = () =>
    handler(
      makeReq({ body: { server: 'github', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

  beforeEach(() => {
    mockGetConfig.mockImplementation((key: string) =>
      key === 'OAUTH_REQUIRE_STATE' ? 'false' : key === 'NODE_ENV' ? 'production' : undefined,
    )
    takenUsernames()
    mockResourceCreate.mockResolvedValue({
      statusCode: 201,
      body: { props: { id: 'created-id', username: 'created' } },
    })
    mockStoreCreate.mockResolvedValue({ affected: 1 })
    vi.spyOn(authorization, 'setAsync').mockImplementation(async () => 'mock-jwt-token')
  })

  it('claims the provider handle (`vialoh@github` → `vialoh`), not the flattened mash', async () => {
    wireGet('vialoh@github')

    const result = await run()

    expect(result?.statusCode).toBe(200)
    expect(createdUsername()).toBe('vialoh')
  })

  it('works for every bond format: gitlab handle, google email, plain non-contract username', async () => {
    // GitLab-style handle.
    wireGet('octo-fan@gitlab')
    await run()
    expect(createdUsername()).toBe('octo-fan')

    // Google-style email-based handle (email, then `@google`).
    wireGet('jane.doe@gmail.com@google')
    await run()
    expect(createdUsername()).toBe('jane.doe')

    // A bond that ignores the `handle@provider` contract entirely (no `@`).
    wireGet('zoe.chan')
    await run()
    expect(createdUsername()).toBe('zoe.chan')
  })

  it('falls back to the oauthId when the provider sends no username at all', async () => {
    wireGet(undefined, 'gh-98765')

    const result = await run()

    expect(result?.statusCode).toBe(200)
    expect(createdUsername()).toBe('gh-98765')
  })

  it('falls back to the oauthId when the handle sanitizes to nothing (never the provider name)', async () => {
    wireGet('!!!@github', '555001')

    const result = await run()

    expect(result?.statusCode).toBe(200)
    // `!!!` sanitizes to nothing and flattening the full string would yield
    // the provider name `github` — the oauthId is the sensible fallback.
    expect(createdUsername()).toBe('555001')
  })

  it('appends a short numeric suffix when the handle is taken, re-checking each candidate', async () => {
    wireGet('vialoh@github')
    takenUsernames('vialoh')

    const result = await run()

    expect(result?.statusCode).toBe(200)
    expect(createdUsername()).toBe('vialoh2')
  })

  it('walks numeric suffixes until one is free', async () => {
    wireGet('vialoh@github')
    takenUsernames('vialoh', 'vialoh2', 'vialoh3', 'vialoh4', 'vialoh5')

    const result = await run()

    expect(result?.statusCode).toBe(200)
    expect(createdUsername()).toBe('vialoh6')
  })

  it('switches to an id-based suffix after the numeric budget, so the loop always terminates', async () => {
    wireGet('vialoh@github')
    const taken: string[] = ['vialoh']
    for (let i = 2; i <= 11; i++) taken.push(`vialoh${i}`)
    takenUsernames(...taken)

    const result = await run()

    expect(result?.statusCode).toBe(200)
    // Attempts 11+ append `00000000` (the mocked uuid's first 8 chars) + attempt.
    expect(createdUsername()).toBe('vialoh0000000011')
  })

  it('caps the derived username at 255 characters even with a suffix', async () => {
    const longHandle = `${'a'.repeat(300)}@github`
    wireGet(longHandle)
    takenUsernames('a'.repeat(255))

    const result = await run()

    expect(result?.statusCode).toBe(200)
    const username = createdUsername()
    expect(username.length).toBeLessThanOrEqual(255)
    expect(username).toBe(`${'a'.repeat(254)}2`)
  })
})

// ===== 5c. OAuth email verification + verified-trust linking (logInOAuth.ts) =

describe('logInOAuth handler — email verification + verified-trust linking', () => {
  const handler = logInOAuth(testResource)

  const oauthProviderFor = (props: {
    email?: string
    emailVerified?: boolean
    oauthId?: string
  }) => ({
    verify: vi.fn().mockResolvedValue({
      oauthServer: 'google',
      oauthId: props.oauthId ?? 'new-google-id',
      username: 'newuser',
      name: 'New User',
      email: props.email,
      emailVerified: props.emailVerified,
      oauthData: { sub: props.oauthId ?? 'new-google-id' },
    }),
  })

  const wireGet = (provider: unknown) =>
    mockGet.mockImplementation((category: string) => {
      if (category === 'oauth') return provider
      if (category === 'device') return { createOrUpdate: vi.fn().mockResolvedValue('device-id') }
      return null
    })

  beforeEach(() => {
    vi.spyOn(authorization, 'setAsync').mockImplementation(async () => 'mock-jwt-token')
    // These tests exercise post-auth collision/linking logic, not CSRF — opt out
    // of the mandatory state gate so the requests don't need a state+cookie pair.
    mockGetConfig.mockImplementation((key: string) =>
      key === 'OAUTH_REQUIRE_STATE' ? 'false' : key === 'NODE_ENV' ? 'production' : undefined,
    )
  })

  it('links a provider-VERIFIED email into an existing UNVERIFIED account (anti-squatting)', async () => {
    wireGet(oauthProviderFor({ email: 'owner@example.com', emailVerified: true }))
    // 1st findOne (oauthServer+oauthId) → no match.
    // 2nd findOne (email) → an existing, *unverified* local account (the squatter).
    mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'squatter-id',
      email: 'owner@example.com',
      emailVerified: false,
    })
    mockUpdateById.mockResolvedValue({ affected: 1 })
    // The merged row after linking.
    mockFindById.mockResolvedValue({
      id: 'squatter-id',
      email: 'owner@example.com',
      emailVerified: true,
      oauthServer: 'google',
      oauthId: 'new-google-id',
    })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    // No second account created — the OAuth identity is linked into the existing row.
    expect(mockResourceCreate).not.toHaveBeenCalled()
    // The existing account is claimed: OAuth identity attached + marked verified.
    expect(mockUpdateById).toHaveBeenCalledWith(
      'users',
      'squatter-id',
      expect.objectContaining({
        oauthServer: 'google',
        oauthId: 'new-google-id',
        emailVerified: true,
      }),
    )
  })

  it('does NOT take over an already-VERIFIED account even with a verified OAuth email', async () => {
    wireGet(oauthProviderFor({ email: 'owner@example.com', emailVerified: true }))
    mockFindOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'rightful-id', email: 'owner@example.com', emailVerified: true })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(409)
    expect(result?.body?.errorKey).toBe('user.error.oauthEmailCollision')
    expect(mockUpdateById).not.toHaveBeenCalled()
    expect(mockResourceCreate).not.toHaveBeenCalled()
  })

  it('does NOT link when the OAuth email is UNVERIFIED, even against an unverified account', async () => {
    wireGet(oauthProviderFor({ email: 'owner@example.com', emailVerified: false }))
    mockFindOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'other-id', email: 'owner@example.com', emailVerified: false })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(409)
    expect(mockUpdateById).not.toHaveBeenCalled()
  })

  it('normalizes the OAuth email (case/whitespace) before the collision lookup', async () => {
    wireGet(oauthProviderFor({ email: '  Owner@Example.COM ', emailVerified: false }))
    mockFindOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'other-id', email: 'owner@example.com', emailVerified: false })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(409)
    // The email lookup must use the normalized (trimmed + lowercased) form so a
    // case variant cannot slip past the UNIQUE column.
    expect(mockFindOne).toHaveBeenCalledWith('users', [
      { field: 'email', operator: '=', value: 'owner@example.com' },
    ])
  })

  it('persists emailVerified when creating a brand-new OAuth user', async () => {
    wireGet(oauthProviderFor({ email: 'fresh@example.com', emailVerified: true }))
    // No oauth match, no email collision, username free → all findOne → null.
    mockFindOne.mockResolvedValue(null)
    mockResourceCreate.mockResolvedValue({
      statusCode: 201,
      body: { props: { id: 'created-id', username: 'newuser', email: 'fresh@example.com' } },
    })
    mockStoreCreate.mockResolvedValue({ affected: 1 })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    expect(mockResourceCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        props: expect.objectContaining({
          email: 'fresh@example.com',
          emailVerified: true,
        }),
      }),
    )
  })

  it('converts a TOCTOU UNIQUE-collision (create fails, email now exists) into 409, not 500', async () => {
    wireGet(oauthProviderFor({ email: 'race@example.com', emailVerified: false }))
    // Pre-checks: no oauth match, no email collision, username free.
    // Post-create re-check (4th findOne): the email now exists (a concurrent
    // request inserted it between our check and our insert).
    mockFindOne
      .mockResolvedValueOnce(null) // oauthServer+oauthId
      .mockResolvedValueOnce(null) // email pre-check
      .mockResolvedValueOnce(null) // username uniqueness
      .mockResolvedValueOnce({ id: 'raced-id', email: 'race@example.com' }) // post-create race re-check
    // The insert is rejected by the UNIQUE constraint → resource returns non-201.
    mockResourceCreate.mockResolvedValue({
      statusCode: 400,
      body: { error: 'duplicate key', errorKey: 'resource.error.unableToCreate' },
    })

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(409)
    expect(result?.body?.errorKey).toBe('user.error.oauthEmailCollision')
  })
})

// ===== 5d. Pre-account-hijacking defense on verified-OAuth claim (M1-1) =====

describe('logInOAuth handler — pre-account-hijacking defense (M1-1)', () => {
  const oauthHandler = logInOAuth(testResource)
  const loginHandler = logIn(testResource)

  // Generic in-memory row matcher for findOne's condition array.
  const matches = (
    row: Record<string, unknown> | undefined,
    conditions: Array<{ field: string; value: unknown }>,
  ) => conditions.every((c) => row?.[c.field] === c.value)

  beforeEach(() => {
    vi.spyOn(authorization, 'setAsync').mockImplementation(async () => 'mock-jwt-token')
    // Exercise the post-auth claim logic, not CSRF — opt out of the state gate.
    mockGetConfig.mockImplementation((key: string) =>
      key === 'OAUTH_REQUIRE_STATE' ? 'false' : key === 'NODE_ENV' ? 'production' : undefined,
    )
  })

  it('wipes the squatter password + revokes sessions so the old password is rejected after a verified OAuth claim, while OAuth login succeeds', async () => {
    // The attacker pre-registered the victim's email with a password THEY control,
    // creating an unverified local account (emailVerified defaults to false).
    const usersTable = new Map<string, Record<string, unknown>>([
      [
        'squatter-id',
        {
          id: 'squatter-id',
          username: 'victim',
          email: 'victim@example.com',
          emailVerified: false,
          twoFactorEnabled: true,
        },
      ],
    ])
    const secretsTable = new Map<string, Record<string, unknown>>([
      [
        'squatter-id',
        {
          id: 'squatter-id',
          passwordHash: 'attacker-known-hash',
          twoFactorSecret: 'attacker-2fa-secret',
        },
      ],
    ])
    const tableFor = (table: string) => (table === 'users' ? usersTable : secretsTable)

    mockFindOne.mockImplementation(
      async (table: string, conditions: Array<{ field: string; value: unknown }>) => {
        for (const row of tableFor(table).values()) {
          if (matches(row, conditions)) return row
        }
        return null
      },
    )
    mockFindById.mockImplementation(
      async (table: string, id: string) => tableFor(table).get(id) ?? null,
    )
    mockUpdateById.mockImplementation(
      async (table: string, id: string, patch: Record<string, unknown>) => {
        const row = tableFor(table).get(id)
        if (row) Object.assign(row, patch)
        return { affected: 1 }
      },
    )

    const deleteByUserId = vi.fn().mockResolvedValue(undefined)
    mockGet.mockImplementation((category: string) => {
      if (category === 'oauth') {
        return {
          verify: vi.fn().mockResolvedValue({
            oauthServer: 'google',
            oauthId: 'victim-google-sub',
            username: 'victimg',
            name: 'Victim',
            email: 'victim@example.com',
            emailVerified: true,
            oauthData: { sub: 'victim-google-sub' },
          }),
        }
      }
      if (category === 'device') {
        return { createOrUpdate: vi.fn().mockResolvedValue('fresh-device-id'), deleteByUserId }
      }
      return null
    })

    // 1) The victim signs in via Google (provider-VERIFIED email) — claims the row.
    const oauthResult = await oauthHandler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    // Legitimate behavior preserved: the verified owner is logged in.
    expect(oauthResult?.statusCode).toBe(200)
    // The account is claimed by the OAuth identity and marked verified.
    expect(usersTable.get('squatter-id')?.emailVerified).toBe(true)
    expect(usersTable.get('squatter-id')?.oauthId).toBe('victim-google-sub')
    // The squatter's credentials are now untrusted: password + 2FA secrets wiped...
    expect(secretsTable.get('squatter-id')?.passwordHash).toBeNull()
    expect(secretsTable.get('squatter-id')?.twoFactorSecret).toBeNull()
    expect(usersTable.get('squatter-id')?.twoFactorEnabled).toBe(false)
    // ...and every prior device/session revoked.
    expect(deleteByUserId).toHaveBeenCalledWith('squatter-id')

    // 2) The attacker tries to keep using the original password → MUST be rejected,
    //    because the password secret no longer exists on the now-verified account.
    mockCompare.mockResolvedValue(true) // even if compare were reached, it'd "match".
    const loginResult = await loginHandler(
      makeReq({ body: { username: 'victim', password: 'attacker-password' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(loginResult?.statusCode).toBe(403)
    expect(loginResult?.body).toMatchObject({ errorKey: 'user.error.invalidCredentials' })
    // The wiped hash means the attacker's stored secret is never consulted: the
    // only compare this refusal runs is the dummy-KDF timing fill (logIn runs it
    // for every invalid-credentials answer that got no real compare), which is
    // derived from the bond's hash('molecule-dummy-password') and cannot match.
    // Never the wiped 'attacker-known-hash' — that is the hijack this test exists
    // to forbid.
    expect(mockCompare).not.toHaveBeenCalledWith('attacker-password', 'attacker-known-hash')
    expect(mockCompare).not.toHaveBeenCalledWith('attacker-password', null)
    expect(mockCompare).not.toHaveBeenCalledWith('attacker-password', undefined)
  })
})

// ===== 6. Session invalidation on password change (updatePassword.ts) ======

describe('updatePassword handler — session invalidation', () => {
  const handler = updatePassword(testResource)

  it('should call device.deleteByUserId after password change', async () => {
    const deleteByUserId = vi.fn().mockResolvedValue(undefined)
    mockFindById.mockResolvedValue({ id: 'user-id', passwordHash: 'old-hash' })
    mockCompare.mockResolvedValue(true)
    mockHash.mockResolvedValue('new-hash')
    mockUpdateById.mockResolvedValue({ affected: 1 })
    mockGet.mockReturnValue({ deleteByUserId })

    const req = makeReq({
      params: { id: 'user-id' },
      body: { currentPassword: 'oldPassword123', newPassword: 'newPassword456' },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    expect(deleteByUserId).toHaveBeenCalledWith('user-id')
  })

  it('keeps the caller’s own device and revokes every other one (the token in hand stays valid)', async () => {
    // xr-flash-m167: a suite changes the password and then uses the SAME token on the
    // next request. Deleting every device answered that request 401; the caller's
    // device is the one session a password change must spare.
    const deleteByUserId = vi.fn().mockResolvedValue(undefined)
    const deleteOthersByUserId = vi.fn().mockResolvedValue(undefined)
    mockFindById.mockResolvedValue({ id: 'user-id', passwordHash: 'old-hash' })
    mockCompare.mockResolvedValue(true)
    mockHash.mockResolvedValue('new-hash')
    mockUpdateById.mockResolvedValue({ affected: 1 })
    mockGet.mockReturnValue({ deleteByUserId, deleteOthersByUserId })

    const req = makeReq({
      params: { id: 'user-id' },
      body: { currentPassword: 'oldPassword123', newPassword: 'newPassword456' },
    })
    const res = {
      locals: { session: { userId: 'user-id', deviceId: 'current-device' } },
    } as unknown as MoleculeResponse

    const result = await handler(req as MoleculeRequest, res)

    expect(result?.statusCode).toBe(200)
    expect(deleteOthersByUserId).toHaveBeenCalledWith('user-id', 'current-device')
    expect(deleteByUserId).not.toHaveBeenCalled()
  })

  it('should still return 200 if session invalidation fails', async () => {
    const deleteByUserId = vi.fn().mockRejectedValue(new Error('Redis unavailable'))
    mockFindById.mockResolvedValue({ id: 'user-id', passwordHash: 'old-hash' })
    mockCompare.mockResolvedValue(true)
    mockHash.mockResolvedValue('new-hash')
    mockUpdateById.mockResolvedValue({ affected: 1 })
    mockGet.mockReturnValue({ deleteByUserId })

    const req = makeReq({
      params: { id: 'user-id' },
      body: { currentPassword: 'oldPassword123', newPassword: 'newPassword456' },
    })

    const result = await handler(req as MoleculeRequest)

    // Password change succeeded, session invalidation failure is non-critical.
    expect(result?.statusCode).toBe(200)
    expect(deleteByUserId).toHaveBeenCalledWith('user-id')
  })

  it('should clear password reset tokens when changing password', async () => {
    mockFindById.mockResolvedValue({ id: 'user-id', passwordHash: 'old-hash' })
    mockCompare.mockResolvedValue(true)
    mockHash.mockResolvedValue('new-hash')
    mockUpdateById.mockResolvedValue({ affected: 1 })
    mockGet.mockReturnValue({ deleteByUserId: vi.fn().mockResolvedValue(undefined) })

    const req = makeReq({
      params: { id: 'user-id' },
      body: { currentPassword: 'oldPassword123', newPassword: 'newPassword456' },
    })

    await handler(req as MoleculeRequest)

    expect(mockUpdateById).toHaveBeenCalledWith(
      'usersSecrets',
      'user-id',
      expect.objectContaining({
        passwordResetToken: null,
        passwordResetTokenAt: null,
      }),
    )
  })
})

// ===== 7. Authorization cookie settings (authorization.ts) =================

describe('authorization.set — cookie security', () => {
  beforeEach(() => {
    mockSign.mockReturnValue('mock-jwt-token')
  })

  it('should set cookie with sameSite lax', () => {
    mockGetConfig.mockImplementation((key: string) => {
      if (key === 'NODE_ENV') return 'production'
      return undefined
    })

    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    // In production the auth cookies are `__Host-` prefixed (C2-1) so a sibling
    // subdomain cannot shadow them.
    expect(res.cookie).toHaveBeenCalledWith(
      '__Host-sessionId',
      expect.any(String),
      expect.objectContaining({
        sameSite: 'lax',
      }),
    )
  })

  it('production: does NOT use sameSite none (top-level Lax default)', () => {
    mockGetConfig.mockImplementation((key: string) => {
      if (key === 'NODE_ENV') return 'production'
      return undefined
    })

    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    const cookieCall = res.cookie.mock.calls[0]
    const cookieOptions = cookieCall?.[2] as Record<string, unknown>
    expect(cookieOptions.sameSite).not.toBe('none')
    expect(cookieOptions.partitioned).toBeUndefined()
  })

  it('cross-site preview (MOL_CROSS_SITE_COOKIES=1): uses SameSite=None + Secure + Partitioned', () => {
    mockGetConfig.mockImplementation((key: string) => {
      if (key === 'MOL_CROSS_SITE_COOKIES') return '1'
      if (key === 'NODE_ENV') return 'development'
      return undefined
    })

    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    expect(res.cookie).toHaveBeenCalled()
    for (const call of res.cookie.mock.calls) {
      const opts = call[2] as Record<string, unknown>
      expect(opts.sameSite).toBe('none')
      expect(opts.secure).toBe(true)
      expect(opts.partitioned).toBe(true)
    }
  })

  it('dev top-level (no preview flag): plain Lax, NOT Secure, NOT Partitioned', () => {
    mockGetConfig.mockImplementation((key: string) => {
      if (key === 'NODE_ENV') return 'development'
      return undefined
    })

    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    expect(res.cookie).toHaveBeenCalled()
    for (const call of res.cookie.mock.calls) {
      const opts = call[2] as Record<string, unknown>
      expect(opts.sameSite).toBe('lax')
      expect(opts.secure).toBe(false)
      expect(opts.partitioned).toBeUndefined()
    }
  })

  it('should set maxAge to 7 days (604800000 ms)', () => {
    // Explicit production mock — the `__Host-` name assertion below requires it,
    // and this describe has no beforeEach reset (don't rely on leaked state).
    mockGetConfig.mockImplementation((key: string) =>
      key === 'NODE_ENV' ? 'production' : undefined,
    )
    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    const sevenDaysMs = 1000 * 60 * 60 * 24 * 7

    expect(res.cookie).toHaveBeenCalledWith(
      '__Host-sessionId',
      expect.any(String),
      expect.objectContaining({
        maxAge: sevenDaysMs,
      }),
    )
  })

  it('should NOT set maxAge to 1 year', () => {
    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    const oneYearMs = 1000 * 60 * 60 * 24 * 365
    const cookieCall = res.cookie.mock.calls[0]
    const cookieOptions = cookieCall?.[2] as Record<string, unknown>
    expect(cookieOptions.maxAge).not.toBe(oneYearMs)
  })

  it('should set httpOnly to true', () => {
    // Explicit production mock for the `__Host-` name assertion (no beforeEach reset).
    mockGetConfig.mockImplementation((key: string) =>
      key === 'NODE_ENV' ? 'production' : undefined,
    )
    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    expect(res.cookie).toHaveBeenCalledWith(
      '__Host-sessionId',
      expect.any(String),
      expect.objectContaining({
        httpOnly: true,
      }),
    )
  })

  it('should set secure to true in production', () => {
    mockGetConfig.mockImplementation((key: string) => {
      if (key === 'NODE_ENV') return 'production'
      return undefined
    })

    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    expect(res.cookie).toHaveBeenCalledWith(
      '__Host-sessionId',
      expect.any(String),
      expect.objectContaining({
        secure: true,
      }),
    )
  })

  it('should set secure to false in non-production top-level (no preview flag)', () => {
    mockGetConfig.mockImplementation((key: string) => {
      if (key === 'NODE_ENV') return 'development'
      return undefined
    })

    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    expect(res.cookie).toHaveBeenCalledWith(
      'sessionId',
      expect.any(String),
      expect.objectContaining({
        secure: false,
      }),
    )
  })

  it('cross-site preview forces Secure even in non-production (SameSite=None requires it)', () => {
    // Browsers reject None without Secure; Secure over http is permitted on the
    // trustworthy localhost / 127.0.0.1 preview origins.
    mockGetConfig.mockImplementation((key: string) => {
      if (key === 'MOL_CROSS_SITE_COOKIES') return '1'
      if (key === 'NODE_ENV') return 'development'
      return undefined
    })

    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    expect(res.cookie).toHaveBeenCalledWith(
      'sessionId',
      expect.any(String),
      expect.objectContaining({
        secure: true,
      }),
    )
  })

  it('should set the Authorization header with a Bearer token', () => {
    const req = makeReq()
    const res = makeRes()
    const session = { userId: 'user-1', deviceId: 'device-1' }

    authorization.set(req as MoleculeRequest, res as MoleculeResponse, session)

    expect(res.setHeader).toHaveBeenCalledWith('Authorization', expect.stringMatching(/^Bearer .+/))
  })
})

// ===== 8. Privilege escalation prevention (updatePlan.ts) ==================

describe('updatePlan handler — privilege escalation prevention', () => {
  const handler = updatePlan(testResource)

  it('should allow downgrade to free plan when no PlanService is bonded', async () => {
    mockFindById.mockResolvedValue({
      id: 'user-123',
      planKey: 'pro',
      planExpiresAt: null,
    })
    // No PlanService bonded — get('plans') returns falsy.
    mockGet.mockReturnValue(undefined)
    mockResourceUpdate.mockResolvedValue({
      statusCode: 200,
      body: { props: { planKey: '', planAutoRenews: false } },
    })

    const req = makeReq({
      params: { id: 'user-123' },
      body: { planKey: '' },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    // Verify the resource update was called with free planKey and planAutoRenews: false.
    expect(mockResourceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'user-123',
        props: expect.objectContaining({
          planKey: '',
          planAutoRenews: false,
        }),
      }),
    )
  })

  it('should reject upgrade to paid plan when no PlanService is bonded', async () => {
    mockFindById.mockResolvedValue({
      id: 'user-123',
      planKey: '',
    })
    // No PlanService bonded.
    mockGet.mockReturnValue(undefined)

    const req = makeReq({
      params: { id: 'user-123' },
      body: { planKey: 'pro' },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toMatchObject({
      statusCode: 400,
      body: { errorKey: 'user.error.failedToUpdatePlan' },
    })
    // The resource update must NOT have been called — upgrade was blocked.
    expect(mockResourceUpdate).not.toHaveBeenCalled()
  })

  it('should set planAutoRenews to false when downgrading without PlanService', async () => {
    mockFindById.mockResolvedValue({
      id: 'user-456',
      planKey: 'enterprise',
      planExpiresAt: null,
    })
    mockGet.mockReturnValue(undefined)
    mockResourceUpdate.mockResolvedValue({
      statusCode: 200,
      body: { props: { planKey: '', planAutoRenews: false } },
    })

    const req = makeReq({
      params: { id: 'user-456' },
      body: { planKey: '' },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    expect(mockResourceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        props: expect.objectContaining({
          planAutoRenews: false,
        }),
      }),
    )
  })

  it('should return 400 when planKey is missing from request body', async () => {
    const req = makeReq({
      params: { id: 'user-123' },
      body: {},
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toMatchObject({
      statusCode: 400,
      body: { errorKey: 'user.error.planKeyRequired' },
    })
  })

  it('should return 404 when user is not found', async () => {
    mockFindById.mockResolvedValue(null)
    mockGet.mockReturnValue(undefined)

    const req = makeReq({
      params: { id: 'nonexistent-user' },
      body: { planKey: '' },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toMatchObject({
      statusCode: 404,
      body: { errorKey: 'user.error.notFound' },
    })
  })

  it('should reject any non-empty planKey as upgrade attempt without PlanService', async () => {
    mockFindById.mockResolvedValue({
      id: 'user-123',
      planKey: '',
    })
    mockGet.mockReturnValue(undefined)

    // Try several paid plan keys — all should be rejected.
    for (const planKey of ['basic', 'pro', 'enterprise', 'premium']) {
      mockResourceUpdate.mockClear()

      const req = makeReq({
        params: { id: 'user-123' },
        body: { planKey },
      })

      const result = await handler(req as MoleculeRequest)

      expect(result).toMatchObject({
        statusCode: 400,
        body: { errorKey: 'user.error.failedToUpdatePlan' },
      })
      expect(mockResourceUpdate).not.toHaveBeenCalled()
    }
  })

  it('rejects self-grant of a paid apple plan when the provider cannot confirm (no direct-set)', async () => {
    // Regression for C6-1: a free user PATCHing {planKey:'appleMonthly'} must NOT
    // get the paid plan written to their record. The apple plan has a platformKey
    // but the bonded provider has no updateSubscription (receipt-only), so the
    // handler must return an error instead of falling through to a direct set.
    mockFindById.mockResolvedValue({ id: 'user-free', planKey: '', planExpiresAt: null })

    const plansService = {
      findPlan: vi.fn((key: string) => {
        if (key === 'appleMonthly') {
          return { planKey: 'appleMonthly', platformKey: 'apple', platformProductId: 'com.app.pro' }
        }
        if (key === '') return { planKey: '', platformKey: undefined }
        return null
      }),
      findPlanByProductId: vi.fn(),
      getDefaultPlan: vi.fn(),
      getAllPlans: vi.fn(),
    }

    mockGet.mockImplementation((category: string) => {
      if (category === 'plans') return plansService
      // Apple provider: receipt-only, NO updateSubscription.
      if (category === 'payments') return { providerName: 'apple' }
      return undefined
    })

    const req = makeReq({ params: { id: 'user-free' }, body: { planKey: 'appleMonthly' } })

    const result = await handler(req as MoleculeRequest)

    expect(result).toMatchObject({
      statusCode: 400,
      body: { errorKey: 'user.error.subscriptionActivationRequiresVerification' },
    })
    // CRITICAL: the user record must NOT be upgraded to the paid plan.
    expect(mockResourceUpdate).not.toHaveBeenCalled()
  })

  it('rejects a paid planKey that has no platform handler at all (no direct-set)', async () => {
    // A paid plan with no platformKey cannot be confirmed by any provider.
    mockFindById.mockResolvedValue({ id: 'user-free', planKey: '', planExpiresAt: null })

    const plansService = {
      findPlan: vi.fn((key: string) => {
        if (key === 'pro') return { planKey: 'pro', platformKey: undefined }
        if (key === '') return { planKey: '', platformKey: undefined }
        return null
      }),
      findPlanByProductId: vi.fn(),
      getDefaultPlan: vi.fn(),
      getAllPlans: vi.fn(),
    }

    mockGet.mockImplementation((category: string) => {
      if (category === 'plans') return plansService
      return undefined
    })

    const req = makeReq({ params: { id: 'user-free' }, body: { planKey: 'pro' } })

    const result = await handler(req as MoleculeRequest)

    expect(result).toMatchObject({
      statusCode: 400,
      body: { errorKey: 'user.error.subscriptionActivationRequiresVerification' },
    })
    expect(mockResourceUpdate).not.toHaveBeenCalled()
  })

  it('surfaces a bond config-not-configured error as its real 503, not a generic 500 [ambiguous-failure]', async () => {
    // Regression: a bonded provider's updateSubscription (e.g. Stripe) now
    // RETHROWS instead of swallowing a missing-secret error to
    // `{ updated: false }`. This handler's catch must pass the tagged
    // statusCode/errorKey through rather than flattening it to a generic
    // 500 that reads identically to an unrelated server bug.
    mockFindById.mockResolvedValue({ id: 'user-free', planKey: '', planExpiresAt: null })

    const plansService = {
      findPlan: vi.fn((key: string) => {
        if (key === 'proMonthly') {
          return { planKey: 'proMonthly', platformKey: 'stripe', platformProductId: 'price_pro' }
        }
        if (key === '') return { planKey: '', platformKey: undefined }
        return null
      }),
      findPlanByProductId: vi.fn(),
      getDefaultPlan: vi.fn(),
      getAllPlans: vi.fn(),
    }

    const configError = Object.assign(
      new Error('STRIPE_SECRET_KEY is not set — payments is disabled.'),
      { statusCode: 503, errorKey: 'config.notConfigured' },
    )

    mockGet.mockImplementation((category: string) => {
      if (category === 'plans') return plansService
      if (category === 'payments') {
        return {
          providerName: 'stripe',
          updateSubscription: vi.fn().mockRejectedValue(configError),
        }
      }
      return undefined
    })

    const req = makeReq({ params: { id: 'user-free' }, body: { planKey: 'proMonthly' } })

    const result = await handler(req as MoleculeRequest)

    expect(result).toMatchObject({
      statusCode: 503,
      body: {
        errorKey: 'config.notConfigured',
        error: expect.stringContaining('STRIPE_SECRET_KEY'),
      },
    })
    expect(mockResourceUpdate).not.toHaveBeenCalled()
  })

  // Per-seat plans: the buyer says how many units they want, and the provider
  // has to be told. Billing one unit for a plan the app sold as five is a
  // silent revenue loss that no error surface ever reports.
  describe('seat quantity', () => {
    const bondProvider = (updateSubscription: ReturnType<typeof vi.fn>) => {
      const plansService = {
        findPlan: vi.fn((key: string) =>
          key === 'teamMonthly'
            ? { planKey: 'teamMonthly', platformKey: 'stripe', platformProductId: 'price_team' }
            : null,
        ),
        findPlanByProductId: vi.fn(),
        getDefaultPlan: vi.fn(),
        getAllPlans: vi.fn(),
      }
      mockGet.mockImplementation((category: string) => {
        if (category === 'plans') return plansService
        if (category === 'payments') return { providerName: 'stripe', updateSubscription }
        return undefined
      })
    }

    beforeEach(() => {
      mockFindById.mockResolvedValue({ id: 'buyer', planKey: '', planExpiresAt: null })
    })

    it('passes the requested seat count to the provider', async () => {
      const updateSubscription = vi.fn().mockResolvedValue({ updated: false, checkoutUrl: 'u' })
      bondProvider(updateSubscription)

      await handler(
        makeReq({ params: { id: 'buyer' }, body: { planKey: 'teamMonthly', quantity: 5 } }),
      )

      expect(updateSubscription).toHaveBeenCalledWith(expect.objectContaining({ quantity: 5 }))
    })

    it('sends no quantity when none was asked for, so flat plans are unaffected', async () => {
      const updateSubscription = vi.fn().mockResolvedValue({ updated: false, checkoutUrl: 'u' })
      bondProvider(updateSubscription)

      await handler(makeReq({ params: { id: 'buyer' }, body: { planKey: 'teamMonthly' } }))

      expect(updateSubscription).toHaveBeenCalledWith(
        expect.objectContaining({ quantity: undefined }),
      )
    })

    it('never bills zero, a fraction, or a hostile count', async () => {
      for (const [asked, billed] of [
        [0, 1],
        [-4, 1],
        [2.7, 2],
        ['3', 3],
        [1e12, 1000],
        ['nonsense', undefined],
      ] as Array<[unknown, number | undefined]>) {
        const updateSubscription = vi.fn().mockResolvedValue({ updated: false, checkoutUrl: 'u' })
        bondProvider(updateSubscription)

        await handler(
          makeReq({ params: { id: 'buyer' }, body: { planKey: 'teamMonthly', quantity: asked } }),
        )

        expect(updateSubscription, `asked ${String(asked)}`).toHaveBeenCalledWith(
          expect.objectContaining({ quantity: billed }),
        )
      }
    })
  })
})

// ===== 9. Profile avatar + bio updates (update.ts) =========================

describe('update handler — avatar + bio profile fields', () => {
  const handler = update(testResource)

  beforeEach(() => {
    mockResourceUpdate.mockResolvedValue({
      statusCode: 200,
      body: { props: { id: 'user-1' } },
    })
  })

  it('should accept and persist avatar + bio together', async () => {
    const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANS'
    const bio = 'Full-stack developer who loves composable systems.'
    const req = makeReq({ params: { id: 'user-1' }, body: { avatar, bio } })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    expect(mockResourceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'user-1',
        props: expect.objectContaining({ avatar, bio }),
      }),
    )
  })

  it('does NOT let twoFactorEnabled ride the generic update — 2FA step-up bypass [M6-1]', async () => {
    const req = makeReq({
      params: { id: 'user-1' },
      body: { name: 'Renamed', twoFactorEnabled: false },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    expect(mockResourceUpdate).toHaveBeenCalled()
    // The disable of 2FA must go through verifyTwoFactor (TOTP step-up), never the generic
    // authSelf-only update — so the persisted props must NOT carry twoFactorEnabled.
    const passedProps = mockResourceUpdate.mock.calls[0]?.[0]?.props ?? {}
    expect(passedProps).not.toHaveProperty('twoFactorEnabled')
  })

  // findOne is called twice on the email path: the uniqueness check (email=…, id!=…)
  // and the current-user load (id=…). Return the current row only for the id-equals
  // lookup so the change comparison works regardless of call order.
  const mockCurrentEmail = (email: string | null): void => {
    mockFindOne.mockImplementation(
      async (_table: string, conditions: Array<{ field: string; operator: string }>) => {
        const isCurrentUserLoad = conditions.some((c) => c.field === 'id' && c.operator === '=')
        return isCurrentUserLoad ? { id: 'user-1', email } : null
      },
    )
  }

  it('resets emailVerified to false when the email is CHANGED', async () => {
    mockCurrentEmail('old@example.com')
    const req = makeReq({ params: { id: 'user-1' }, body: { email: 'new@example.com' } })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    const passedProps = mockResourceUpdate.mock.calls[0]?.[0]?.props ?? {}
    expect(passedProps.email).toBe('new@example.com')
    // A changed address is unproven — the verified flag must be cleared.
    expect(passedProps.emailVerified).toBe(false)
  })

  it('does NOT reset emailVerified when the email is UNCHANGED', async () => {
    mockCurrentEmail('same@example.com')
    const req = makeReq({ params: { id: 'user-1' }, body: { email: 'same@example.com' } })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    const passedProps = mockResourceUpdate.mock.calls[0]?.[0]?.props ?? {}
    // Re-submitting the same address (e.g. a profile save) must not un-verify.
    expect(passedProps).not.toHaveProperty('emailVerified')
  })

  it('normalizes the stored email (lowercases) to match signup + the login lookup', async () => {
    mockCurrentEmail('old@example.com')
    const req = makeReq({ params: { id: 'user-1' }, body: { email: 'New.User@Example.COM' } })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    const passedProps = mockResourceUpdate.mock.calls[0]?.[0]?.props ?? {}
    // Stored lowercased — else login (which normalizes) can't find the new address.
    expect(passedProps.email).toBe('new.user@example.com')
  })

  it('ignores emailVerified from the request body — no self-verification', async () => {
    mockCurrentEmail('same@example.com')
    const req = makeReq({
      params: { id: 'user-1' },
      body: { email: 'same@example.com', emailVerified: true },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    // The handler builds props field-by-field and never copies req.body.emailVerified,
    // so a caller cannot flip their own verified flag on.
    const passedProps = mockResourceUpdate.mock.calls[0]?.[0]?.props ?? {}
    expect(passedProps.emailVerified).not.toBe(true)
  })

  // Password re-auth gate for email changes: `mockCurrentEmail` above returns
  // NO passwordHash from the secrets lookup, so this variant additionally
  // serves a hash for the `${table}Secrets` id-equals load.
  const mockCurrentEmailWithPassword = (email: string | null): void => {
    mockFindOne.mockImplementation(
      async (table: string, conditions: Array<{ field: string; operator: string }>) => {
        const isIdLoad = conditions.some((c) => c.field === 'id' && c.operator === '=')
        if (!isIdLoad) return null
        if (table.endsWith('Secrets')) return { id: 'user-1', passwordHash: 'stored-hash' }
        return { id: 'user-1', email }
      },
    )
  }

  it('requires the current password to CHANGE the email on a password account', async () => {
    mockCurrentEmailWithPassword('old@example.com')
    const req = makeReq({ params: { id: 'user-1' }, body: { email: 'new@example.com' } })

    const result = await handler(req as MoleculeRequest)

    // The email is the account-recovery anchor: without re-auth, a hijacked
    // session could silently point password reset at an attacker's address.
    expect(result?.statusCode).toBe(400)
    expect(result?.body).toEqual(
      expect.objectContaining({ errorKey: 'user.error.currentPasswordRequired' }),
    )
    expect(mockResourceUpdate).not.toHaveBeenCalled()
  })

  it('rejects an INCORRECT current password on an email change', async () => {
    mockCurrentEmailWithPassword('old@example.com')
    mockCompare.mockResolvedValue(false)
    const req = makeReq({
      params: { id: 'user-1' },
      body: { email: 'new@example.com', currentPassword: 'wrong' },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(403)
    expect(result?.body).toEqual(
      expect.objectContaining({ errorKey: 'user.error.currentPasswordIncorrect' }),
    )
    expect(mockResourceUpdate).not.toHaveBeenCalled()
  })

  it('changes the email with the correct current password', async () => {
    mockCurrentEmailWithPassword('old@example.com')
    mockCompare.mockResolvedValue(true)
    const req = makeReq({
      params: { id: 'user-1' },
      body: { email: 'new@example.com', currentPassword: 'right' },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    expect(mockCompare).toHaveBeenCalledWith('right', 'stored-hash')
    const passedProps = mockResourceUpdate.mock.calls[0]?.[0]?.props ?? {}
    expect(passedProps.email).toBe('new@example.com')
    expect(passedProps.emailVerified).toBe(false)
  })

  it('also gates CLEARING the email behind the current password', async () => {
    mockCurrentEmailWithPassword('old@example.com')
    const req = makeReq({ params: { id: 'user-1' }, body: { email: '' } })

    const result = await handler(req as MoleculeRequest)

    // Removing the address also severs account recovery — same re-auth bar.
    expect(result?.statusCode).toBe(400)
    expect(result?.body).toEqual(
      expect.objectContaining({ errorKey: 'user.error.currentPasswordRequired' }),
    )
  })

  it('does NOT require a password for an UNCHANGED email (plain profile save)', async () => {
    mockCurrentEmailWithPassword('same@example.com')
    const req = makeReq({ params: { id: 'user-1' }, body: { email: 'same@example.com' } })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    expect(mockResourceUpdate).toHaveBeenCalled()
  })

  it('does NOT require a password for OAuth-only accounts (no hash on file)', async () => {
    mockCurrentEmail('old@example.com')
    const req = makeReq({ params: { id: 'user-1' }, body: { email: 'new@example.com' } })

    const result = await handler(req as MoleculeRequest)

    // No password to present — the provider-backed session is the credential.
    expect(result?.statusCode).toBe(200)
    const passedProps = mockResourceUpdate.mock.calls[0]?.[0]?.props ?? {}
    expect(passedProps.email).toBe('new@example.com')
    expect(passedProps.emailVerified).toBe(false)
  })

  it('should reject an avatar larger than the cap (and not persist)', async () => {
    const req = makeReq({
      params: { id: 'user-1' },
      body: { avatar: 'a'.repeat(MAX_AVATAR_LENGTH + 1) },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 400,
        body: expect.objectContaining({ errorKey: 'user.error.avatarTooLarge' }),
      }),
    )
    expect(mockResourceUpdate).not.toHaveBeenCalled()
  })

  it('should accept an avatar exactly at the cap', async () => {
    const req = makeReq({
      params: { id: 'user-1' },
      body: { avatar: 'a'.repeat(MAX_AVATAR_LENGTH) },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toBeTruthy()
    expect(result!.statusCode).not.toBe(400)
    expect(mockResourceUpdate).toHaveBeenCalled()
  })

  it('should reject a bio longer than the cap (and not persist)', async () => {
    const req = makeReq({
      params: { id: 'user-1' },
      body: { bio: 'a'.repeat(MAX_BIO_LENGTH + 1) },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 400,
        body: expect.objectContaining({ errorKey: 'user.error.bioTooLong' }),
      }),
    )
    expect(mockResourceUpdate).not.toHaveBeenCalled()
  })

  it('should accept a bio exactly at the cap', async () => {
    const req = makeReq({
      params: { id: 'user-1' },
      body: { bio: 'a'.repeat(MAX_BIO_LENGTH) },
    })

    const result = await handler(req as MoleculeRequest)

    expect(result).toBeTruthy()
    expect(result!.statusCode).not.toBe(400)
    expect(mockResourceUpdate).toHaveBeenCalled()
  })

  it('should clear the avatar when null is provided', async () => {
    const req = makeReq({ params: { id: 'user-1' }, body: { avatar: null } })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    expect(mockResourceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ props: expect.objectContaining({ avatar: null }) }),
    )
  })

  it('should clear the avatar when an empty string is provided', async () => {
    const req = makeReq({ params: { id: 'user-1' }, body: { avatar: '' } })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    expect(mockResourceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ props: expect.objectContaining({ avatar: null }) }),
    )
  })

  it('should clear the bio when null is provided', async () => {
    const req = makeReq({ params: { id: 'user-1' }, body: { bio: null } })

    const result = await handler(req as MoleculeRequest)

    expect(result?.statusCode).toBe(200)
    expect(mockResourceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ props: expect.objectContaining({ bio: null }) }),
    )
  })
})

describe('readSelf (GET /users/me — cookie session restore)', () => {
  const resource = { name: 'user', tableName: 'users', schema: propsSchema }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns the authenticated user from res.locals.session (no :id param)', async () => {
    mockFindById.mockImplementation((table: string) =>
      table === 'users'
        ? { id: 'u1', email: 'me@example.com', twoFactorEnabled: false }
        : table === 'usersSecrets'
          ? { id: 'u1', pendingTwoFactorSecret: null }
          : null,
    )
    const req = { params: {} } as unknown as MoleculeRequest
    const res = { locals: { session: { userId: 'u1' } } } as unknown as MoleculeResponse

    const result = await readSelf(resource)(req, res)

    expect(result.statusCode).toBe(200)
    expect((result.body as { props: { id: string } }).props.id).toBe('u1')
    // Keyed off the session, never a client-supplied :id.
    expect(mockFindById).toHaveBeenCalledWith('users', 'u1')
  })

  // Sign-up and log-in answer { props, accessToken, user }. An agent's own smoke test read
  // `(await me.json()).user.email` after log-in and found no `user` (harness eval, 2026-11-24).
  it('answers the user as `user` too, the shape sign-up and log-in answer with (OLD MUSTFAIL)', async () => {
    mockFindById.mockImplementation((table: string) =>
      table === 'users'
        ? { id: 'u1', email: 'me@example.com', passwordHash: 'hash' }
        : table === 'usersSecrets'
          ? { id: 'u1', pendingTwoFactorSecret: null }
          : null,
    )
    const req = { params: {} } as unknown as MoleculeRequest
    const res = { locals: { session: { userId: 'u1' } } } as unknown as MoleculeResponse

    const result = await readSelf(resource)(req, res)

    const body = result.body as { props: Record<string, unknown>; user?: Record<string, unknown> }
    expect(body.user?.email).toBe('me@example.com')
    expect(body.user).toEqual(body.props)
    // The same stripped row: no secret column reaches the client under either name.
    expect(body.user).not.toHaveProperty('passwordHash')
  })

  it('401 when there is no session (unauthenticated cookie probe)', async () => {
    const req = { params: {} } as unknown as MoleculeRequest
    const res = { locals: {} } as unknown as MoleculeResponse

    const result = await readSelf(resource)(req, res)

    expect(result.statusCode).toBe(401)
  })

  it('401 when the session references a deleted user', async () => {
    mockFindById.mockResolvedValue(null)
    const req = { params: {} } as unknown as MoleculeRequest
    const res = { locals: { session: { userId: 'gone' } } } as unknown as MoleculeResponse

    const result = await readSelf(resource)(req, res)

    expect(result.statusCode).toBe(401)
  })

  it('echoes accessToken when the request authenticated with an Authorization header', async () => {
    // A RealWorld-style client restores { user, token } from GET /user: it sent the
    // token in the header, so handing it back exposes nothing it does not already hold.
    mockFindById.mockImplementation((table: string) =>
      table === 'users' ? { id: 'u1', email: 'me@example.com' } : null,
    )
    const req = { params: {} } as unknown as MoleculeRequest
    const res = {
      locals: {
        session: { userId: 'u1' },
        [authorization.AUTH_TOKEN_LOCALS_KEY]: 'header-token',
      },
    } as unknown as MoleculeResponse

    const result = await readSelf(resource)(req, res)

    expect(result.statusCode).toBe(200)
    expect((result.body as { accessToken?: string }).accessToken).toBe('header-token')
  })

  it('does NOT echo a token for a cookie-resolved session (the httpOnly token stays unreadable to JS)', async () => {
    mockFindById.mockImplementation((table: string) =>
      table === 'users' ? { id: 'u1', email: 'me@example.com' } : null,
    )
    const req = { params: {} } as unknown as MoleculeRequest
    const res = { locals: { session: { userId: 'u1' } } } as unknown as MoleculeResponse

    const result = await readSelf(resource)(req, res)

    expect(result.statusCode).toBe(200)
    expect(result.body).not.toHaveProperty('accessToken')
  })
})

describe('logout (POST /users/logout — revoke device + clear cookies)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('revokes the session device and clears the credential + hint cookies', async () => {
    const deleteDevice = vi.fn().mockResolvedValue(undefined)
    mockGet.mockImplementation((cat: string) =>
      cat === 'device' ? { delete: deleteDevice } : undefined,
    )
    const cleared: string[] = []
    const res = {
      locals: { session: { userId: 'u1', deviceId: 'd1' } },
      clearCookie: (name: string) => cleared.push(name),
      removeHeader: vi.fn(),
    } as unknown as MoleculeResponse

    const result = await logout()({} as unknown as MoleculeRequest, res)

    expect(result.statusCode).toBe(200)
    expect((result.body as { success: boolean }).success).toBe(true)
    // Device revoked so the JWT is rejected server-side on its next use.
    expect(deleteDevice).toHaveBeenCalledWith('d1')
    // Credential cookies + the non-httpOnly presence hint are all cleared.
    expect(cleared).toContain('token')
    expect(cleared).toContain('sessionId')
    expect(cleared).toContain('mol_auth')
  })

  it('cross-site preview: clears with SameSite=None + Secure + Partitioned so the deletion matches the preview cookie jar', async () => {
    // A Partitioned cookie can only be deleted by a Set-Cookie that ALSO carries
    // Partitioned; a mismatched clear leaves the credential alive (cosmetic logout).
    mockGetConfig.mockImplementation((key: string) =>
      key === 'MOL_CROSS_SITE_COOKIES' ? '1' : key === 'NODE_ENV' ? 'development' : '',
    )
    const clears: Array<{ name: string; options?: Record<string, unknown> }> = []
    const res = {
      locals: { session: { userId: 'u1', deviceId: 'd1' } },
      clearCookie: (name: string, options?: Record<string, unknown>) =>
        clears.push({ name, options }),
      removeHeader: vi.fn(),
    } as unknown as MoleculeResponse

    await logout()({} as unknown as MoleculeRequest, res)

    // The current-name clears (token/sessionId/mol_auth) carry the None + Secure +
    // Partitioned attributes; the legacy plain-name fallback stays a bare path clear.
    for (const base of ['token', 'sessionId', 'mol_auth']) {
      const match = clears.find(
        (c) => c.name === base && (c.options as Record<string, unknown>)?.partitioned === true,
      )
      expect(match, `${base} must be cleared with Partitioned`).toBeTruthy()
      expect(match?.options?.sameSite).toBe('none')
      expect(match?.options?.secure).toBe(true)
      expect(match?.options?.path).toBe('/')
    }
  })

  it('production: clears with SameSite=Lax + Secure (no Partitioned) — matches the __Host- set', async () => {
    mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'production' : ''))
    const clears: Array<{ name: string; options?: Record<string, unknown> }> = []
    const res = {
      locals: { session: { userId: 'u1', deviceId: 'd1' } },
      clearCookie: (name: string, options?: Record<string, unknown>) =>
        clears.push({ name, options }),
      removeHeader: vi.fn(),
    } as unknown as MoleculeResponse

    await logout()({} as unknown as MoleculeRequest, res)

    // Prod clears the `__Host-` names and `mol_auth` with Lax + Secure + Path=/, no Partitioned.
    const hostToken = clears.find((c) => c.name === '__Host-token')
    expect(hostToken, '__Host-token must be cleared').toBeTruthy()
    expect(hostToken?.options?.sameSite).toBe('lax')
    expect(hostToken?.options?.secure).toBe(true)
    expect(hostToken!.options!.partitioned).toBeUndefined()
    expect(hostToken?.options?.path).toBe('/')

    const molAuth = clears.find((c) => c.name === 'mol_auth')
    expect(molAuth, 'mol_auth must be cleared').toBeDefined()
    expect(molAuth!.options).toEqual({ secure: true, sameSite: 'lax', path: '/' })
    expect(molAuth!.options!.partitioned).toBeUndefined()
  })

  it('development top-level (no MOL_CROSS_SITE_COOKIES): clears mol_auth with plain path:/ and no Partitioned', async () => {
    mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'development' : ''))
    const clears: Array<{ name: string; options?: Record<string, unknown> }> = []
    const res = {
      locals: { session: { userId: 'u1', deviceId: 'd1' } },
      clearCookie: (name: string, options?: Record<string, unknown>) =>
        clears.push({ name, options }),
      removeHeader: vi.fn(),
    } as unknown as MoleculeResponse

    await logout()({} as unknown as MoleculeRequest, res)

    const molAuth = clears.find((c) => c.name === 'mol_auth')
    expect(molAuth, 'mol_auth must be cleared').toBeDefined()
    expect(molAuth!.options).toEqual({ secure: false, sameSite: 'lax', path: '/' })
    expect(molAuth!.options!.partitioned).toBeUndefined()
  })

  it('production with MOL_CROSS_SITE_COOKIES=1: clears __Host- credentials and mol_auth with Partitioned plus legacy plain clears', async () => {
    mockGetConfig.mockImplementation((key: string) =>
      key === 'MOL_CROSS_SITE_COOKIES' ? '1' : key === 'NODE_ENV' ? 'production' : '',
    )
    const clears: Array<{ name: string; options?: Record<string, unknown> }> = []
    const res = {
      locals: { session: { userId: 'u1', deviceId: 'd1' } },
      clearCookie: (name: string, options?: Record<string, unknown>) =>
        clears.push({ name, options }),
      removeHeader: vi.fn(),
    } as unknown as MoleculeResponse

    await logout()({} as unknown as MoleculeRequest, res)

    const expectedCrossSite = {
      secure: true,
      sameSite: 'none',
      partitioned: true,
      path: '/',
    }
    expect(clears).toContainEqual({ name: '__Host-token', options: expectedCrossSite })
    expect(clears).toContainEqual({ name: '__Host-sessionId', options: expectedCrossSite })
    expect(clears).toContainEqual({ name: 'mol_auth', options: expectedCrossSite })
    expect(clears).toContainEqual({ name: 'token', options: { path: '/' } })
    expect(clears).toContainEqual({ name: 'sessionId', options: { path: '/' } })
  })

  it('still clears cookies (200) when there is no device on the session', async () => {
    const res = {
      locals: { session: { userId: 'u1' } },
      clearCookie: vi.fn(),
      removeHeader: vi.fn(),
    }

    const result = await logout()(
      {} as unknown as MoleculeRequest,
      res as unknown as MoleculeResponse,
    )

    expect(result.statusCode).toBe(200)
    expect(res.clearCookie).toHaveBeenCalled()
  })
})

// ===== 9. Secret columns never leave in auth responses ======================
// `logIn` / `create` / `logInOAuth` echo the user row back (the auth client
// stores `{ accessToken, user }`). The row is a `SELECT *` (or the create's
// echoed props), so a consuming app that keeps e.g. an email-confirmation token
// on the `users` table would otherwise hand the account holder their own token
// on every login — self-verify with no mailbox. Same denylist as a self-read.
describe('auth responses strip secret user columns', () => {
  const SECRETS = {
    emailConfirmationToken: 'confirm-me',
    passwordResetToken: 'reset-me',
    anonymousSecretHash: 'guest-hash',
    oauthData: { refresh_token: 'r' },
    oauthId: 'oauth-123',
    stripeCustomerId: 'cus_123',
  }

  it('logIn omits secret columns from props AND user', async () => {
    const handler = logIn(testResource)
    mockFindOne.mockResolvedValue({
      id: 'user-1',
      username: 'testuser',
      email: 'u@example.com',
      emailVerified: false,
      ...SECRETS,
    })
    mockFindById.mockResolvedValue({ id: 'user-1', passwordHash: 'hash' })
    mockCompare.mockResolvedValue(true)
    mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })
    vi.spyOn(authorization, 'setAsync').mockImplementation(async () => 'token' as never)

    const result = await handler(
      makeReq({ body: { username: 'testuser', password: 'correct-password' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    expect(result?.body && 'props' in result.body).toBe(true)
    if (!result?.body || !('props' in result.body)) {
      throw new Error('Expected 200 login body with props and user')
    }
    for (const key of ['props', 'user'] as const) {
      const payload = result.body[key]
      expect(payload).toMatchObject({ id: 'user-1', email: 'u@example.com', emailVerified: false })
      for (const secret of Object.keys(SECRETS)) expect(payload).not.toHaveProperty(secret)
    }
  })

  it('create omits secret columns from the echoed row', async () => {
    const handler = create(testResource)
    mockFindOne.mockResolvedValue(null)
    mockHash.mockResolvedValue('hashed-password')
    mockStoreCreate.mockResolvedValue({ affected: 1 })
    mockResourceCreate.mockResolvedValue({
      statusCode: 201,
      body: {
        props: { id: 'created-id', username: 'newuser', email: 'n@example.com', ...SECRETS },
      },
    })
    mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })
    vi.spyOn(authorization, 'setAsync').mockImplementation(async () => 'token' as never)

    const result = await handler(
      makeReq({
        body: { username: 'newuser', email: 'n@example.com', password: 'longenough' },
      }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(201)
    const body = result?.body
    expect(body).toMatchObject({
      props: { id: 'created-id', email: 'n@example.com' },
      user: { id: 'created-id', email: 'n@example.com' },
    })
    for (const key of ['props', 'user'] as const) {
      for (const secret of Object.keys(SECRETS)) {
        expect(body).not.toHaveProperty(`${key}.${secret}`)
      }
    }
  })

  it('logInOAuth omits secret columns from props', async () => {
    const handler = logInOAuth(testResource)
    mockGetConfig.mockImplementation((key: string) =>
      key === 'OAUTH_REQUIRE_STATE' ? 'false' : key === 'NODE_ENV' ? 'production' : undefined,
    )
    mockGet.mockImplementation((category: string) => {
      if (category === 'oauth')
        return {
          verify: vi.fn().mockResolvedValue({
            oauthServer: 'google',
            oauthId: 'oauth-123',
            username: 'existing',
            email: 'e@example.com',
            oauthData: {},
          }),
        }
      if (category === 'device') return { createOrUpdate: vi.fn().mockResolvedValue('device-id') }
      return null
    })
    // Existing account matched by oauthServer+oauthId — a full SELECT * row.
    mockFindById.mockResolvedValue({ id: 'user-9' })
    mockUpdateById.mockResolvedValue({ affected: 1 })
    mockFindOne.mockResolvedValue({
      id: 'user-9',
      username: 'existing',
      email: 'e@example.com',
      oauthServer: 'google',
      ...SECRETS,
    })
    vi.spyOn(authorization, 'setAsync').mockImplementation(async () => 'mock-jwt-token')

    const result = await handler(
      makeReq({ body: { server: 'google', code: 'auth-code' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    const payload = result?.body?.props as Record<string, unknown>
    expect(payload).toMatchObject({ id: 'user-9', email: 'e@example.com' })
    for (const secret of Object.keys(SECRETS)) expect(payload).not.toHaveProperty(secret)
  })
})

// ===== 10. The module doc's response adaptation, against the real handler =====
// m261 (+06:35 → +08:13) wrapped `handlers.create`/`logIn` to emit RealWorld's
// `{ user: { …, token } }` and read the token from the `Authorization` RESPONSE header;
// the answer was `token: null`, and it then read the package's compiled `dist` to discover
// `body.accessToken`. The module doc now carries the adaptation, so these prove the two
// promises it makes: the raw token is in the body (the header holds a scheme-prefixed copy),
// and the body's user fields are the safe ones — an error body has no token key at all.
describe('the documented handler-response adaptation (m261)', () => {
  it('reads the raw token from body.accessToken, not the prefixed response header', async () => {
    const handler = logIn(testResource)
    mockFindOne.mockResolvedValue({
      id: 'user-1',
      username: 'testuser',
      email: 'u@example.com',
      emailVerified: false,
      passwordResetToken: 'reset-me',
    })
    mockFindById.mockResolvedValue({ id: 'user-1', passwordHash: 'hash' })
    mockCompare.mockResolvedValue(true)
    mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })
    mockSign.mockReturnValue('mock-jwt-token')
    const res = makeRes()

    const result = await handler(
      makeReq({ body: { username: 'testuser', password: 'correct-password' } }) as MoleculeRequest,
      res as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(200)
    // The doc's guard: an error or 2FA body carries no `accessToken` key.
    if (!result || !('accessToken' in result.body)) throw new Error('expected a success body')

    // The body holds the raw token; the header holds the SAME token behind the mount's scheme,
    // so a wrapper that forwards the header value forwards `Bearer …`, not the token.
    expect(result.body.accessToken).toBe('mock-jwt-token')
    expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer mock-jwt-token')

    const { props, user, accessToken } = result.body
    expect(accessToken).toBe('mock-jwt-token')
    expect(props).toMatchObject({ id: 'user-1', email: 'u@example.com' })
    expect(user).toMatchObject({ id: 'user-1', email: 'u@example.com' })
    expect(props).not.toHaveProperty('passwordResetToken')
    expect(user).not.toHaveProperty('passwordResetToken')
  })

  it('sends a failed login’s error body unchanged, with no accessToken key', async () => {
    const handler = logIn(testResource)
    mockFindOne.mockResolvedValue(null)

    const result = await handler(
      makeReq({ body: { username: 'nobody', password: 'wrong-password' } }) as MoleculeRequest,
      makeRes() as MoleculeResponse,
    )

    expect(result?.statusCode).toBe(403)
    expect(result?.body).not.toHaveProperty('accessToken')
    expect(result?.body).toHaveProperty('errorKey', 'user.error.invalidCredentials')
  })
})
