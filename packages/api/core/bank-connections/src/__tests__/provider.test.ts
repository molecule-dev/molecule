/**
 * Tests for the bank-connections bond accessors and convenience delegates,
 * against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as bankConnections from '../index.js'
import {
  BOND_TYPE,
  createLinkToken,
  exchangePublicToken,
  getAccounts,
  getProvider,
  hasProvider,
  removeConnection,
  requireProvider,
  setProvider,
  syncTransactions,
} from '../provider.js'
import type {
  BankAccount,
  BankConnectionsProvider,
  BankTransaction,
  BankTransactionSyncResult,
} from '../types.js'

const ACCESS_TOKEN = 'access-sandbox-secret'

const account: BankAccount = {
  id: 'acc_1',
  name: 'Checking',
  mask: '0000',
  type: 'depository',
  subtype: 'checking',
  balances: { current: 110, available: 100, limit: null, currencyCode: 'USD' },
}

const transaction: BankTransaction = {
  id: 'txn_1',
  accountId: 'acc_1',
  amount: 12.5,
  currencyCode: 'USD',
  date: '2026-12-01',
  name: 'Coffee',
  merchantName: 'Cafe',
  pending: false,
  category: ['FOOD_AND_DRINK', 'FOOD_AND_DRINK_COFFEE'],
}

const page: BankTransactionSyncResult = {
  added: [transaction],
  modified: [],
  removed: ['txn_0'],
  nextCursor: 'cursor-2',
  hasMore: false,
}

/**
 * Builds a provider whose every method is a mock with a fixed answer.
 * @param overrides - Methods to replace.
 * @returns The mock provider.
 */
const createMockProvider = (
  overrides: Partial<BankConnectionsProvider> = {},
): BankConnectionsProvider => ({
  name: 'mock',
  createLinkToken: vi
    .fn<BankConnectionsProvider['createLinkToken']>()
    .mockResolvedValue({ linkToken: 'link-sandbox-1', expiration: '2026-12-17T20:00:00Z' }),
  exchangePublicToken: vi
    .fn<BankConnectionsProvider['exchangePublicToken']>()
    .mockResolvedValue({ accessToken: ACCESS_TOKEN, itemId: 'item_1' }),
  getAccounts: vi.fn<BankConnectionsProvider['getAccounts']>().mockResolvedValue([account]),
  syncTransactions: vi.fn<BankConnectionsProvider['syncTransactions']>().mockResolvedValue(page),
  removeConnection: vi.fn<BankConnectionsProvider['removeConnection']>().mockResolvedValue(),
  ...overrides,
})

describe('@molecule/api-bank-connections provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'bank-connections' bond type", () => {
    expect(BOND_TYPE).toBe('bank-connections')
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

    it('requireProvider throws an error naming the bank-connections bond', () => {
      expect(() => requireProvider()).toThrow(/bank-connections/)
    })

    it('every convenience function rejects instead of resolving', async () => {
      await expect(createLinkToken({ userId: 'u', clientName: 'App' })).rejects.toThrow(
        /bank-connections/,
      )
      await expect(exchangePublicToken('public-token')).rejects.toThrow(/bank-connections/)
      await expect(getAccounts(ACCESS_TOKEN)).rejects.toThrow(/bank-connections/)
      await expect(syncTransactions(ACCESS_TOKEN)).rejects.toThrow(/bank-connections/)
      await expect(removeConnection(ACCESS_TOKEN)).rejects.toThrow(/bank-connections/)
    })

    it('validateBonds reports the missing bank-connections bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*bank-connections/)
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

    it('a later setProvider replaces the earlier one', () => {
      const first = createMockProvider({ name: 'first' })
      const second = createMockProvider({ name: 'second' })
      setProvider(first)
      setProvider(second)
      expect(requireProvider()).toBe(second)
    })
  })

  describe('convenience delegates', () => {
    it('createLinkToken passes the params through and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const params = {
        userId: 'user-123',
        clientName: 'Budgetly',
        products: ['transactions'],
        countryCodes: ['US', 'CA'],
        language: 'fr',
        redirectUri: 'https://app.example.com/oauth',
        webhookUrl: 'https://api.example.com/webhooks/plaid',
      }

      await expect(createLinkToken(params)).resolves.toEqual({
        linkToken: 'link-sandbox-1',
        expiration: '2026-12-17T20:00:00Z',
      })
      expect(provider.createLinkToken).toHaveBeenCalledExactlyOnceWith(params)
    })

    it('exchangePublicToken passes the public token through', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(exchangePublicToken('public-sandbox-1')).resolves.toEqual({
        accessToken: ACCESS_TOKEN,
        itemId: 'item_1',
      })
      expect(provider.exchangePublicToken).toHaveBeenCalledExactlyOnceWith('public-sandbox-1')
    })

    it('getAccounts passes the access token through', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getAccounts(ACCESS_TOKEN)).resolves.toEqual([account])
      expect(provider.getAccounts).toHaveBeenCalledExactlyOnceWith(ACCESS_TOKEN)
    })

    it('syncTransactions passes the access token and options through', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(
        syncTransactions(ACCESS_TOKEN, { cursor: 'cursor-1', count: 250 }),
      ).resolves.toBe(page)
      expect(provider.syncTransactions).toHaveBeenCalledExactlyOnceWith(ACCESS_TOKEN, {
        cursor: 'cursor-1',
        count: 250,
      })
    })

    it('syncTransactions without options passes undefined, not an invented cursor', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await syncTransactions(ACCESS_TOKEN)
      expect(provider.syncTransactions).toHaveBeenCalledExactlyOnceWith(ACCESS_TOKEN, undefined)
    })

    it('removeConnection passes the access token through and resolves undefined', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(removeConnection(ACCESS_TOKEN)).resolves.toBeUndefined()
      expect(provider.removeConnection).toHaveBeenCalledExactlyOnceWith(ACCESS_TOKEN)
    })

    it('propagates a provider rejection unchanged', async () => {
      const failure = new Error('ITEM_LOGIN_REQUIRED')
      setProvider(
        createMockProvider({
          getAccounts: vi.fn<BankConnectionsProvider['getAccounts']>().mockRejectedValue(failure),
        }),
      )

      await expect(getAccounts(ACCESS_TOKEN)).rejects.toBe(failure)
    })

    it('resolves the provider at call time, so a provider bonded later is used', async () => {
      const early = createMockProvider({ name: 'early' })
      const late = createMockProvider({ name: 'late' })
      setProvider(early)
      setProvider(late)

      await getAccounts(ACCESS_TOKEN)
      expect(late.getAccounts).toHaveBeenCalledTimes(1)
      expect(early.getAccounts).not.toHaveBeenCalled()
    })
  })

  it('the package barrel re-exports the accessors and delegates', () => {
    expect(bankConnections.BOND_TYPE).toBe('bank-connections')
    for (const name of [
      'setProvider',
      'getProvider',
      'hasProvider',
      'requireProvider',
      'createLinkToken',
      'exchangePublicToken',
      'getAccounts',
      'syncTransactions',
      'removeConnection',
    ] as const) {
      expect(typeof bankConnections[name]).toBe('function')
    }
  })
})
