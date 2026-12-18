import { beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'

import {
  confirmPhoneCode,
  getPhoneVerificationStatus,
  getProvider,
  hasProvider,
  isPhoneVerificationError,
  maskPhoneNumber,
  normalizePhone,
  PhoneVerificationError,
  type PhoneVerificationLimitScope,
  type PhoneVerificationProvider,
  requestPhoneCode,
  revokePendingPhoneCodes,
  setProvider,
} from '../index.js'

function createMockProvider(): PhoneVerificationProvider {
  return {
    normalizePhone: vi.fn((raw: string) => raw.replace(/\s+/g, '')),
    requestCode: vi.fn(async ({ phone }) => ({
      phone,
      maskedPhone: maskPhoneNumber(phone),
      expiresAt: new Date(Date.now() + 600_000),
      expiresInSeconds: 600,
      resendAfterSeconds: 30,
      deliveryId: 'msg-1',
    })),
    confirmCode: vi.fn(async ({ phone }) => ({
      verified: true as const,
      phone: phone ?? '+14155552671',
      verifiedAt: new Date(),
    })),
    getStatus: vi.fn(async () => ({
      verified: true,
      phone: '+14155552671',
      verifiedAt: new Date(),
    })),
    revokePending: vi.fn(async () => {}),
  }
}

describe('@molecule/api-phone-verification', () => {
  beforeEach(() => {
    unbond('phone-verification')
  })

  it('reports unbonded state and throws when no provider is bonded', () => {
    expect(hasProvider()).toBe(false)
    expect(() => getProvider()).toThrow()
  })

  it('delegates all convenience helpers to the bonded provider', async () => {
    const provider = createMockProvider()
    setProvider(provider)

    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(provider)
    expect(normalizePhone('+1 415 555 2671')).toBe('+14155552671')

    const req = await requestPhoneCode({ subjectId: 'user-1', phone: '+14155552671' })
    expect(req.deliveryId).toBe('msg-1')
    expect(provider.requestCode).toHaveBeenCalledWith({
      subjectId: 'user-1',
      phone: '+14155552671',
    })

    const conf = await confirmPhoneCode({
      subjectId: 'user-1',
      code: '123456',
      phone: '+14155552671',
    })
    expect(conf.verified).toBe(true)
    expect(provider.confirmCode).toHaveBeenCalledWith({
      subjectId: 'user-1',
      code: '123456',
      phone: '+14155552671',
    })

    const status = await getPhoneVerificationStatus('user-1')
    expect(status.verified).toBe(true)
    expect(provider.getStatus).toHaveBeenCalledWith('user-1')

    await revokePendingPhoneCodes('user-1')
    expect(provider.revokePending).toHaveBeenCalledWith('user-1')
  })

  it('maps PhoneVerificationError codes to predictable HTTP status codes', () => {
    const rateLimited = new PhoneVerificationError('rate_limited', 'Too many requests', {
      retryAfterSeconds: 120,
    })
    expect(isPhoneVerificationError(rateLimited)).toBe(true)
    expect(isPhoneVerificationError(new Error('other'))).toBe(false)
    expect(rateLimited.httpStatus).toBe(429)
    expect(rateLimited.retryAfterSeconds).toBe(120)

    expect(new PhoneVerificationError('invalid_phone', 'Bad phone').httpStatus).toBe(400)
    expect(new PhoneVerificationError('reauth_required', 'Reauth').httpStatus).toBe(403)
    expect(new PhoneVerificationError('phone_in_use', 'In use').httpStatus).toBe(409)
    expect(new PhoneVerificationError('too_many_attempts', 'Locked').httpStatus).toBe(429)
    expect(new PhoneVerificationError('delivery_failed', 'Down').httpStatus).toBe(502)

    const notConfigured = new PhoneVerificationError('not_configured', 'SMS is not configured')
    expect(notConfigured.code).toBe('not_configured')
    expect(notConfigured.httpStatus).toBe(503)
    expect(notConfigured.limitScope).toBeUndefined()
    expect(notConfigured.windowSeconds).toBeUndefined()
  })

  it('attaches limitScope and windowSeconds metadata on PhoneVerificationError', () => {
    const scopes: PhoneVerificationLimitScope[] = ['subject', 'phone', 'global', 'cooldown']
    for (const scope of scopes) {
      const err = new PhoneVerificationError('rate_limited', 'Limited', {
        retryAfterSeconds: 45,
        limitScope: scope,
        windowSeconds: scope === 'cooldown' ? 30 : 3600,
      })
      expect(err.code).toBe('rate_limited')
      expect(err.httpStatus).toBe(429)
      expect(err.retryAfterSeconds).toBe(45)
      expect(err.limitScope).toBe(scope)
      expect(err.windowSeconds).toBe(scope === 'cooldown' ? 30 : 3600)
    }
  })

  it('masks phone numbers safely without exposing middle digits', () => {
    expect(maskPhoneNumber('+14155552671')).toBe('+14•••••2671')
    expect(maskPhoneNumber('+447911123456')).toBe('+44••••••3456')
    expect(maskPhoneNumber('1234')).toBe('••••')
  })
})
