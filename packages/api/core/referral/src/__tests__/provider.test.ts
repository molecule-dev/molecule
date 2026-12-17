/**
 * Tests for the referral bond accessors and convenience delegates, against
 * the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond } from '@molecule/api-bond'

import * as referral from '../index.js'
import {
  attributeReferralSignup,
  BOND_TYPE,
  createReferralCode,
  getProvider,
  getReferralAttribution,
  getReferralCode,
  getReferralStats,
  hasProvider,
  listReferralCodes,
  markReferralQualified,
  markReferralRejected,
  markReferralRewarded,
  requireProvider,
  setProvider,
} from '../provider.js'
import type {
  ReferralAttribution,
  ReferralCode,
  ReferralProvider,
  ReferralStats,
} from '../types.js'

const code: ReferralCode = {
  id: '6f1c1f6e-1d2b-4c35-9d55-0a4f4b8c2e11',
  userId: 'user-1',
  code: 'ALICE-2026',
  active: true,
  maxUses: null,
  uses: 0,
  expiresAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
}

const attribution: ReferralAttribution = {
  id: '0f8fad5b-d9cb-469f-a165-70867728950e',
  codeId: code.id,
  referrerId: 'user-1',
  refereeId: 'user-2',
  status: 'pending',
  createdAt: '2026-12-02T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
}

const stats: ReferralStats = {
  totalReferrals: 3,
  qualifiedReferrals: 2,
  rewardedReferrals: 1,
  totalRewardCents: 1000,
}

const createMockProvider = (): ReferralProvider => ({
  name: 'mock',
  createCode: vi.fn<ReferralProvider['createCode']>().mockResolvedValue(code),
  getCode: vi.fn<ReferralProvider['getCode']>().mockResolvedValue(code),
  listCodes: vi.fn<ReferralProvider['listCodes']>().mockResolvedValue([code]),
  attributeSignup: vi.fn<ReferralProvider['attributeSignup']>().mockResolvedValue(attribution),
  getAttributionForReferee: vi
    .fn<ReferralProvider['getAttributionForReferee']>()
    .mockResolvedValue(attribution),
  markQualified: vi
    .fn<ReferralProvider['markQualified']>()
    .mockResolvedValue({ ...attribution, status: 'qualified' }),
  markRewarded: vi
    .fn<ReferralProvider['markRewarded']>()
    .mockResolvedValue({ ...attribution, status: 'rewarded' }),
  markRejected: vi
    .fn<ReferralProvider['markRejected']>()
    .mockResolvedValue({ ...attribution, status: 'rejected' }),
  getStats: vi.fn<ReferralProvider['getStats']>().mockResolvedValue(stats),
})

describe('@molecule/api-referral provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'referral' bond type", () => {
    expect(BOND_TYPE).toBe('referral')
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

    it('requireProvider throws an error that names setProvider and keeps the cause', () => {
      let caught: unknown
      try {
        requireProvider()
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toMatch(/Referral provider not configured/)
      expect((caught as Error).message).toMatch(/setProvider/)
      expect((caught as Error).message).toMatch(/@molecule\/api-referral-database/)
      expect((caught as Error).cause).toBeInstanceOf(Error)
    })

    it('every convenience delegate rejects', async () => {
      await expect(createReferralCode({ userId: 'user-1' })).rejects.toThrow(/not configured/)
      await expect(getReferralCode('ALICE-2026')).rejects.toThrow(/not configured/)
      await expect(listReferralCodes('user-1')).rejects.toThrow(/not configured/)
      await expect(
        attributeReferralSignup({ code: 'ALICE-2026', refereeId: 'user-2' }),
      ).rejects.toThrow(/not configured/)
      await expect(getReferralAttribution('user-2')).rejects.toThrow(/not configured/)
      await expect(markReferralQualified(attribution.id)).rejects.toThrow(/not configured/)
      await expect(markReferralRewarded(attribution.id)).rejects.toThrow(/not configured/)
      await expect(markReferralRejected(attribution.id)).rejects.toThrow(/not configured/)
      await expect(getReferralStats('user-1')).rejects.toThrow(/not configured/)
    })
  })

  describe('when a provider is bonded', () => {
    let provider: ReferralProvider

    beforeEach(() => {
      provider = createMockProvider()
      setProvider(provider)
    })

    it('hasProvider, getProvider and requireProvider return it', () => {
      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('createReferralCode delegates the params', async () => {
      const params = {
        userId: 'user-1',
        code: 'alice-2026',
        maxUses: 10,
        expiresAt: '2027-01-01T00:00:00.000Z',
        metadata: { campaign: 'winter' },
      }
      await expect(createReferralCode(params)).resolves.toBe(code)
      expect(provider.createCode).toHaveBeenCalledWith(params)
    })

    it('getReferralCode delegates to getCode and passes null through', async () => {
      await expect(getReferralCode('ALICE-2026')).resolves.toBe(code)
      expect(provider.getCode).toHaveBeenCalledWith('ALICE-2026')
      vi.mocked(provider.getCode).mockResolvedValueOnce(null)
      await expect(getReferralCode('NOPE-0000')).resolves.toBeNull()
    })

    it('listReferralCodes delegates to listCodes', async () => {
      await expect(listReferralCodes('user-1')).resolves.toEqual([code])
      expect(provider.listCodes).toHaveBeenCalledWith('user-1')
    })

    it('attributeReferralSignup delegates to attributeSignup', async () => {
      const params = { code: 'ALICE-2026', refereeId: 'user-2' }
      await expect(attributeReferralSignup(params)).resolves.toBe(attribution)
      expect(provider.attributeSignup).toHaveBeenCalledWith(params)
    })

    it('getReferralAttribution delegates to getAttributionForReferee', async () => {
      await expect(getReferralAttribution('user-2')).resolves.toBe(attribution)
      expect(provider.getAttributionForReferee).toHaveBeenCalledWith('user-2')
    })

    it('markReferralQualified delegates the id and reward (or no reward)', async () => {
      const reward = { amountCents: 500, currency: 'EUR' }
      await expect(markReferralQualified(attribution.id, reward)).resolves.toMatchObject({
        status: 'qualified',
      })
      expect(provider.markQualified).toHaveBeenCalledWith(attribution.id, reward)
      await markReferralQualified(attribution.id)
      expect(provider.markQualified).toHaveBeenLastCalledWith(attribution.id, undefined)
    })

    it('markReferralRewarded and markReferralRejected delegate the id', async () => {
      await expect(markReferralRewarded(attribution.id)).resolves.toMatchObject({
        status: 'rewarded',
      })
      expect(provider.markRewarded).toHaveBeenCalledWith(attribution.id)
      await expect(markReferralRejected(attribution.id)).resolves.toMatchObject({
        status: 'rejected',
      })
      expect(provider.markRejected).toHaveBeenCalledWith(attribution.id)
    })

    it('getReferralStats delegates to getStats', async () => {
      await expect(getReferralStats('user-1')).resolves.toBe(stats)
      expect(provider.getStats).toHaveBeenCalledWith('user-1')
    })

    it('propagates a provider rejection unchanged', async () => {
      const failure = new referral.ReferralError('self_referral', 'You cannot refer yourself.')
      vi.mocked(provider.attributeSignup).mockRejectedValueOnce(failure)
      await expect(
        attributeReferralSignup({ code: 'ALICE-2026', refereeId: 'user-1' }),
      ).rejects.toBe(failure)
    })
  })

  it('the package entry re-exports the accessors, delegates, errors and validators', () => {
    expect(referral.setProvider).toBe(setProvider)
    expect(referral.requireProvider).toBe(requireProvider)
    expect(referral.attributeReferralSignup).toBe(attributeReferralSignup)
    expect(typeof referral.ReferralError).toBe('function')
    expect(typeof referral.isReferralError).toBe('function')
    expect(typeof referral.normalizeReferralCode).toBe('function')
    expect(typeof referral.validateReferralCode).toBe('function')
    expect(typeof referral.isReferralCodeUsable).toBe('function')
    expect(referral.REFERRAL_CODE_PATTERN).toBeInstanceOf(RegExp)
  })
})
