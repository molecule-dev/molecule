/**
 * Tests for the email verification bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as emailVerification from '../index.js'
import {
  BOND_TYPE,
  getProvider,
  hasProvider,
  issueEmailVerification,
  pruneExpiredEmailVerifications,
  requireProvider,
  revokeEmailVerifications,
  setProvider,
  verifyEmail,
} from '../provider.js'
import type {
  EmailVerificationProvider,
  IssuedVerification,
  IssueVerificationParams,
  VerifyEmailResult,
} from '../types.js'

const issueParams: IssueVerificationParams = {
  userId: 'user-1',
  email: 'ada@example.com',
  purpose: 'email_change',
  ttlSeconds: 3_600,
}

const issued: IssuedVerification = {
  id: 'verification-1',
  token: 'dG9r' + 'ZW4tdGhhdC1pcy1ub3QtcmVhbGx5LXJhbmRvbS1hdC1hbGw',
  userId: 'user-1',
  email: 'ada@example.com',
  purpose: 'email_change',
  expiresAt: '2026-12-18T12:00:00.000Z',
}

const verified: VerifyEmailResult = {
  valid: true,
  userId: 'user-1',
  email: 'ada@example.com',
  purpose: 'email_change',
}

const createMockProvider = (
  overrides: Partial<EmailVerificationProvider> = {},
): EmailVerificationProvider => ({
  name: 'mock',
  issue: vi.fn<EmailVerificationProvider['issue']>().mockResolvedValue(issued),
  verify: vi.fn<EmailVerificationProvider['verify']>().mockResolvedValue(verified),
  revokeForUser: vi.fn<EmailVerificationProvider['revokeForUser']>().mockResolvedValue(2),
  pruneExpired: vi.fn<EmailVerificationProvider['pruneExpired']>().mockResolvedValue(5),
  ...overrides,
})

describe('@molecule/api-email-verification provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'email-verification' bond type", () => {
    expect(BOND_TYPE).toBe('email-verification')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming the email-verification bond', () => {
      expect(() => requireProvider()).toThrow(/email-verification/)
    })

    it('every convenience function rejects (never reports a token as valid)', async () => {
      await expect(issueEmailVerification(issueParams)).rejects.toThrow(/email-verification/)
      await expect(verifyEmail(issued.token)).rejects.toThrow(/email-verification/)
      await expect(revokeEmailVerifications('user-1')).rejects.toThrow(/email-verification/)
      await expect(pruneExpiredEmailVerifications()).rejects.toThrow(/email-verification/)
    })

    it('validateBonds reports the missing email-verification bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*email-verification/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('satisfies validateBonds', () => {
      setProvider(createMockProvider())
      expect(() => validateBonds()).not.toThrow()
    })

    it('replaces the previous provider when bonded again', () => {
      const first = createMockProvider()
      const second = createMockProvider({ name: 'second' })
      setProvider(first)
      setProvider(second)

      expect(requireProvider()).toBe(second)
    })

    it('issueEmailVerification passes params unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(issueEmailVerification(issueParams)).resolves.toBe(issued)
      expect(provider.issue).toHaveBeenCalledTimes(1)
      expect(provider.issue).toHaveBeenCalledWith(issueParams)
    })

    it('verifyEmail passes the token unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(verifyEmail(issued.token)).resolves.toBe(verified)
      expect(provider.verify).toHaveBeenCalledTimes(1)
      expect(provider.verify).toHaveBeenCalledWith(issued.token)
    })

    it('verifyEmail returns rejections unchanged', async () => {
      const rejected: VerifyEmailResult = { valid: false, reason: 'superseded' }
      const provider = createMockProvider({
        verify: vi.fn<EmailVerificationProvider['verify']>().mockResolvedValue(rejected),
      })
      setProvider(provider)

      await expect(verifyEmail('stale')).resolves.toEqual({ valid: false, reason: 'superseded' })
    })

    it('revokeEmailVerifications passes the user and purpose and returns the count', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(revokeEmailVerifications('user-1', 'signup')).resolves.toBe(2)
      expect(provider.revokeForUser).toHaveBeenCalledWith('user-1', 'signup')
    })

    it('revokeEmailVerifications leaves purpose undefined to revoke every purpose', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await revokeEmailVerifications('user-1')
      expect(provider.revokeForUser).toHaveBeenCalledWith('user-1', undefined)
    })

    it('pruneExpiredEmailVerifications returns the provider count', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(pruneExpiredEmailVerifications()).resolves.toBe(5)
      expect(provider.pruneExpired).toHaveBeenCalledTimes(1)
    })

    it('propagates provider rejections', async () => {
      const failure = new Error('store unavailable')
      const provider = createMockProvider({
        issue: vi.fn<EmailVerificationProvider['issue']>().mockRejectedValue(failure),
      })
      setProvider(provider)

      await expect(issueEmailVerification(issueParams)).rejects.toBe(failure)
    })
  })
})

describe('@molecule/api-email-verification exports', () => {
  it('re-exports the accessors, delegates, guard and constants from the package entry', () => {
    expect(emailVerification.BOND_TYPE).toBe('email-verification')
    expect(emailVerification.setProvider).toBe(setProvider)
    expect(emailVerification.getProvider).toBe(getProvider)
    expect(emailVerification.hasProvider).toBe(hasProvider)
    expect(emailVerification.requireProvider).toBe(requireProvider)
    expect(emailVerification.issueEmailVerification).toBe(issueEmailVerification)
    expect(emailVerification.verifyEmail).toBe(verifyEmail)
    expect(emailVerification.revokeEmailVerifications).toBe(revokeEmailVerifications)
    expect(emailVerification.pruneExpiredEmailVerifications).toBe(pruneExpiredEmailVerifications)
    expect(typeof emailVerification.isEmailVerificationPurpose).toBe('function')
  })

  it('lists every purpose and failure reason', () => {
    expect(emailVerification.EMAIL_VERIFICATION_PURPOSES).toEqual(['signup', 'email_change'])
    expect(emailVerification.EMAIL_VERIFICATION_FAILURE_REASONS).toEqual([
      'invalid',
      'expired',
      'used',
      'superseded',
    ])
  })
})

describe('isEmailVerificationPurpose', () => {
  it.each(['signup', 'email_change'])('accepts %s', (value) => {
    expect(emailVerification.isEmailVerificationPurpose(value)).toBe(true)
  })

  it.each([['password_reset'], ['SIGNUP'], [''], [undefined], [null], [1], [{}]])(
    'rejects %j',
    (value) => {
      expect(emailVerification.isEmailVerificationPurpose(value)).toBe(false)
    },
  )
})
