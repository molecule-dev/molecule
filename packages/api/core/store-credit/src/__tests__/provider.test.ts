/**
 * Tests for the gift-cards bond accessors and convenience delegates, against
 * the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond } from '@molecule/api-bond'

import * as giftCards from '../index.js'
import {
  BOND_TYPE,
  disableGiftCard,
  getGiftCardByCode,
  getGiftCardTransactions,
  getProvider,
  hasProvider,
  issueGiftCard,
  redeemGiftCard,
  refundGiftCard,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { GiftCard, GiftCardsProvider, GiftCardTransaction, IssuedGiftCard } from '../types.js'

const card: GiftCard = {
  id: '6f1c1f6e-1d2b-4c35-9d55-0a4f4b8c2e11',
  codeLast4: 'B2RF',
  initialBalanceCents: 2500,
  balanceCents: 1500,
  currency: 'USD',
  status: 'active',
  expiresAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
}

const issued: IssuedGiftCard = { ...card, balanceCents: 2500, code: '7KQM-3XWD-9TPA-HC4N-B2RF' }

const transaction: GiftCardTransaction = {
  id: '0f8fad5b-d9cb-469f-a165-70867728950e',
  cardId: card.id,
  type: 'redeem',
  amountCents: 1000,
  balanceAfterCents: 1500,
  referenceId: 'order-1',
  idempotencyKey: 'redeem:order-1',
  createdAt: '2026-12-02T00:00:00.000Z',
}

const createMockProvider = (): GiftCardsProvider => ({
  name: 'mock',
  issue: vi.fn<GiftCardsProvider['issue']>().mockResolvedValue(issued),
  getByCode: vi.fn<GiftCardsProvider['getByCode']>().mockResolvedValue(card),
  redeem: vi.fn<GiftCardsProvider['redeem']>().mockResolvedValue({ card, transaction }),
  refund: vi.fn<GiftCardsProvider['refund']>().mockResolvedValue({ card, transaction }),
  disable: vi.fn<GiftCardsProvider['disable']>().mockResolvedValue({ ...card, status: 'disabled' }),
  getTransactions: vi.fn<GiftCardsProvider['getTransactions']>().mockResolvedValue([transaction]),
})

describe('@molecule/api-store-credit provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'gift-cards' bond type", () => {
    expect(BOND_TYPE).toBe('gift-cards')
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
      expect((caught as Error).message).toMatch(/Gift-cards provider not configured/)
      expect((caught as Error).message).toMatch(/setProvider/)
      expect((caught as Error).cause).toBeInstanceOf(Error)
    })

    it('every convenience delegate rejects', async () => {
      await expect(issueGiftCard({ amountCents: 2500 })).rejects.toThrow(/not configured/)
      await expect(getGiftCardByCode('ABCD')).rejects.toThrow(/not configured/)
      await expect(redeemGiftCard({ code: 'ABCD', amountCents: 1 })).rejects.toThrow(
        /not configured/,
      )
      await expect(refundGiftCard({ cardId: card.id, amountCents: 1 })).rejects.toThrow(
        /not configured/,
      )
      await expect(disableGiftCard(card.id)).rejects.toThrow(/not configured/)
      await expect(getGiftCardTransactions(card.id)).rejects.toThrow(/not configured/)
    })
  })

  describe('when a provider is bonded', () => {
    let provider: GiftCardsProvider

    beforeEach(() => {
      provider = createMockProvider()
      setProvider(provider)
    })

    it('hasProvider, getProvider and requireProvider return it', () => {
      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('issueGiftCard delegates the params and returns the plaintext code', async () => {
      const params = { amountCents: 2500, currency: 'usd', recipientEmail: 'a@example.com' }
      await expect(issueGiftCard(params)).resolves.toBe(issued)
      expect(provider.issue).toHaveBeenCalledWith(params)
    })

    it('getGiftCardByCode delegates to getByCode and passes null through', async () => {
      await expect(getGiftCardByCode('7KQM-3XWD')).resolves.toBe(card)
      expect(provider.getByCode).toHaveBeenCalledWith('7KQM-3XWD')
      vi.mocked(provider.getByCode).mockResolvedValueOnce(null)
      await expect(getGiftCardByCode('nope')).resolves.toBeNull()
    })

    it('redeemGiftCard and refundGiftCard delegate the params', async () => {
      const redeem = {
        code: '7KQM-3XWD-9TPA-HC4N-B2RF',
        amountCents: 1000,
        currency: 'USD',
        referenceId: 'order-1',
        idempotencyKey: 'redeem:order-1',
      }
      await expect(redeemGiftCard(redeem)).resolves.toEqual({ card, transaction })
      expect(provider.redeem).toHaveBeenCalledWith(redeem)

      const refund = { cardId: card.id, amountCents: 1000, idempotencyKey: 'refund:order-1' }
      await expect(refundGiftCard(refund)).resolves.toEqual({ card, transaction })
      expect(provider.refund).toHaveBeenCalledWith(refund)
    })

    it('disableGiftCard and getGiftCardTransactions delegate the card id', async () => {
      await expect(disableGiftCard(card.id)).resolves.toMatchObject({ status: 'disabled' })
      expect(provider.disable).toHaveBeenCalledWith(card.id)
      await expect(getGiftCardTransactions(card.id)).resolves.toEqual([transaction])
      expect(provider.getTransactions).toHaveBeenCalledWith(card.id)
    })

    it('propagates a provider rejection unchanged', async () => {
      const failure = new giftCards.GiftCardError('insufficient_balance', 'low')
      vi.mocked(provider.redeem).mockRejectedValueOnce(failure)
      await expect(redeemGiftCard({ code: 'ABCD', amountCents: 1 })).rejects.toBe(failure)
    })
  })

  it('the package entry re-exports the accessors, delegates, errors and validators', () => {
    expect(giftCards.setProvider).toBe(setProvider)
    expect(giftCards.requireProvider).toBe(requireProvider)
    expect(giftCards.redeemGiftCard).toBe(redeemGiftCard)
    expect(typeof giftCards.GiftCardError).toBe('function')
    expect(typeof giftCards.isGiftCardError).toBe('function')
    expect(typeof giftCards.validateAmountCents).toBe('function')
    expect(typeof giftCards.normalizeGiftCardCode).toBe('function')
    expect(typeof giftCards.normalizeCurrency).toBe('function')
  })
})
