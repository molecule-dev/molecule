/**
 * Regression tests for non-string credential inputs and bcrypt >72-byte
 * password RangeError handling across `@molecule/api-resource-user` handlers
 * and `provisionUser`.
 *
 * @module
 */
const {
  mockFindById,
  mockFindOne,
  mockStoreCreate,
  mockUpdateById,
  mockUpdateMany,
  mockHash,
  mockCompare,
  mockResourceCreate,
  mockSupportsTransactions,
} = vi.hoisted(() => ({
  mockFindById: vi.fn(),
  mockFindOne: vi.fn(),
  mockStoreCreate: vi.fn(),
  mockUpdateById: vi.fn(),
  mockUpdateMany: vi.fn(),
  mockHash: vi.fn(),
  mockCompare: vi.fn(),
  mockResourceCreate: vi.fn(),
  mockSupportsTransactions: vi.fn(() => false),
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findById: mockFindById,
  findOne: mockFindOne,
  create: mockStoreCreate,
  updateById: mockUpdateById,
  updateMany: mockUpdateMany,
  supportsTransactions: mockSupportsTransactions,
}))

vi.mock('@molecule/api-password', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hash: mockHash,
  compare: mockCompare,
}))

vi.mock('@molecule/api-resource', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: vi.fn(() => mockResourceCreate),
}))

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn(
    (key: string, _values?: unknown, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  ),
}))

vi.mock('@molecule/api-config', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get: vi.fn((_key: string, defaultValue?: unknown) => defaultValue),
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { create } from '../handlers/create.js'
import { logIn } from '../handlers/logIn.js'
import { logInOAuth } from '../handlers/logInOAuth.js'
import { resetPassword } from '../handlers/resetPassword.js'
import { updatePassword } from '../handlers/updatePassword.js'
import { verifyTwoFactor } from '../handlers/verifyTwoFactor.js'
import { resetUserResourceHooks } from '../hooks.js'
import { provisionUser } from '../provisioning.js'
import { propsSchema } from '../schema.js'
import { hashResetToken } from '../utilities/hashResetToken.js'
import { resetSecurityLimitsForTests } from '../utilities/securityLimits.js'

const handlerResource = { name: 'User', tableName: 'users', schema: propsSchema }

describe('user auth non-string input and password-length RangeError guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetSecurityLimitsForTests()
    resetUserResourceHooks()
    mockFindOne.mockResolvedValue(null)
    mockFindById.mockResolvedValue(null)
    mockCompare.mockResolvedValue(false)
  })

  it('rejects non-string credentials in logIn with 403 invalidCredentials and non-string 2FA token with 403', async () => {
    const handler = logIn(handlerResource)
    const res = { locals: {}, cookie: vi.fn() } as never

    const badObjLogin = await handler(
      {
        body: { email: { $ne: null } as unknown as string, password: 123 as unknown as string },
      } as never,
      res,
    )
    expect(badObjLogin.statusCode).toBe(403)
    expect(badObjLogin.body).toMatchObject({ errorKey: 'user.error.invalidCredentials' })
    expect(mockFindOne).not.toHaveBeenCalled()

    // Non-string twoFactorToken returns 403 invalidTwoFactorToken instead of crashing
    mockFindOne.mockResolvedValue({
      id: 'user-1',
      username: 'alice',
      twoFactorEnabled: true,
    })
    mockFindById.mockResolvedValueOnce({
      id: 'user-1',
      passwordHash: '$2b$12$fake',
      twoFactorSecret: 'JBSWY3DPEHPK3PXP',
    })
    mockCompare.mockResolvedValueOnce(true)
    const bad2fa = await handler(
      {
        body: {
          username: 'alice',
          password: 'correct-password',
          twoFactorToken: 123456 as unknown as string,
        },
      } as never,
      res,
    )
    expect(bad2fa.statusCode).toBe(403)
    expect(bad2fa.body).toMatchObject({ errorKey: 'user.error.invalidTwoFactorToken' })
  })

  it('rejects non-string token in verifyTwoFactor enable/disable with 400', async () => {
    mockFindById.mockResolvedValue({
      id: 'user-1',
      pendingTwoFactorSecret: 'JBSWY3DPEHPK3PXP',
      twoFactorSecret: 'JBSWY3DPEHPK3PXP',
    })
    const handler = verifyTwoFactor(handlerResource)
    const enableRes = await handler({
      params: { id: 'user-1' },
      body: { action: 'enable', token: 123456 as unknown as string },
    } as never)
    expect(enableRes.statusCode).toBe(400)
    expect(enableRes.body).toMatchObject({ errorKey: 'user.error.tokenRequired' })

    const disableRes = await handler({
      params: { id: 'user-1' },
      body: { action: 'disable', token: { code: '123456' } as unknown as string },
    } as never)
    expect(disableRes.statusCode).toBe(400)
    expect(disableRes.body).toMatchObject({ errorKey: 'user.error.tokenRequired' })
  })

  it('returns 400 passwordTooLong in create without creating an orphaned user row when hash throws RangeError', async () => {
    mockHash.mockRejectedValueOnce(
      new RangeError('bcrypt passwords must be at most 72 UTF-8 bytes.'),
    )
    const handler = create(handlerResource)
    const result = await handler(
      {
        body: {
          username: 'alice',
          email: 'alice@example.com',
          password: 'a'.repeat(80),
        },
      } as never,
      { locals: {} } as never,
    )
    expect(result?.statusCode).toBe(400)
    expect(result?.body).toMatchObject({ errorKey: 'user.error.passwordTooLong' })
    expect(mockResourceCreate).not.toHaveBeenCalled()
    expect(mockStoreCreate).not.toHaveBeenCalled()

    // Non-string password returns 400 passwordRequired
    const nonString = await handler(
      { body: { username: 'bob', password: 12345678 as unknown as string } } as never,
      { locals: {} } as never,
    )
    expect(nonString?.statusCode).toBe(400)
    expect(nonString?.body).toMatchObject({ errorKey: 'user.error.passwordRequired' })
  })

  it('returns 400 for non-string passwords and bcrypt RangeError in updatePassword and resetPassword', async () => {
    const updateHandler = updatePassword(handlerResource)
    const nonStringUpdate = await updateHandler({
      params: { id: 'user-1' },
      body: { newPassword: 12345678 as unknown as string },
    } as never)
    expect(nonStringUpdate.statusCode).toBe(400)
    expect(nonStringUpdate.body).toMatchObject({ errorKey: 'user.error.newPasswordRequired' })

    mockFindById.mockResolvedValueOnce({ id: 'user-1', passwordHash: '$2b$12$fake' })
    mockCompare.mockResolvedValueOnce(true)
    mockHash.mockRejectedValueOnce(
      new RangeError('bcrypt passwords must be at most 72 UTF-8 bytes.'),
    )
    const tooLongUpdate = await updateHandler({
      params: { id: 'user-1' },
      body: { currentPassword: 'old-password', newPassword: 'b'.repeat(80) },
    } as never)
    expect(tooLongUpdate.statusCode).toBe(400)
    expect(tooLongUpdate.body).toMatchObject({ errorKey: 'user.error.passwordTooLong' })

    const resetHandler = resetPassword(handlerResource)
    const nonStringReset = await resetHandler({
      body: { token: 123 as unknown as string, password: 'valid-password' },
    } as never)
    expect(nonStringReset.statusCode).toBe(400)
    expect(nonStringReset.body).toMatchObject({ errorKey: 'user.error.tokenRequired' })

    const rawToken = 'reset-token-abc'
    mockFindOne.mockResolvedValue({
      id: 'user-1',
      passwordResetToken: hashResetToken(rawToken),
      passwordResetTokenAt: new Date().toISOString(),
    })
    mockHash.mockRejectedValueOnce(
      new RangeError('bcrypt passwords must be at most 72 UTF-8 bytes.'),
    )
    const tooLongReset = await resetHandler({
      body: { token: rawToken, password: 'c'.repeat(80) },
    } as never)
    expect(tooLongReset.statusCode).toBe(400)
    expect(tooLongReset.body).toMatchObject({ errorKey: 'user.error.passwordTooLong' })
  })

  it('rejects non-string server, code, or state in logInOAuth with 400 / 403', async () => {
    const handler = logInOAuth(handlerResource)
    const res = { locals: {}, clearCookie: vi.fn() } as never

    const badServer = await handler(
      { body: { server: 123 as unknown as string, code: 'abc' }, cookies: {} } as never,
      res,
    )
    expect(badServer.statusCode).toBe(400)

    const badState = await handler(
      {
        body: { server: 'github', code: 'abc', state: { bad: true } as unknown as string },
        cookies: { oauth_state: 'expected' },
      } as never,
      res,
    )
    expect(badState.statusCode).toBe(403)
    expect(badState.body).toMatchObject({ errorKey: 'user.error.oauthStateMismatch' })
  })

  it('maps hash RangeError in provisionUser to invalidPassword / passwordTooLong', async () => {
    mockHash.mockRejectedValueOnce(
      new RangeError('bcrypt passwords must be at most 72 UTF-8 bytes.'),
    )
    const result = await provisionUser(handlerResource, {
      props: { username: 'seeded', email: 'seeded@example.com' },
      password: 'd'.repeat(80),
    })
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'invalidPassword',
      errorKey: 'user.error.passwordTooLong',
    })
    expect(mockStoreCreate).not.toHaveBeenCalled()
  })

  it('rejects malformed ReDoS-shaped emails in linear time in create()', async () => {
    const handler = create(handlerResource)
    const start = Date.now()
    const result = await handler(
      {
        body: {
          username: 'alice',
          email: `a@${'a.'.repeat(500)}`,
          password: 'valid-password-123',
        },
      } as never,
      { locals: {} } as never,
    )
    expect(Date.now() - start).toBeLessThan(200)
    expect(result?.statusCode).toBe(400)
    expect(result?.body).toMatchObject({ errorKey: 'user.error.emailInvalid' })
  })
})
