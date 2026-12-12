/**
 * Tests for `@molecule/app-iap-revenuecat`.
 */

import { describe, expect, it, vi } from 'vitest'

import { createRevenueCatIAPProvider } from '../provider.js'
import type { RevenueCatCustomerInfo, RevenueCatPurchasesPlugin } from '../types.js'

const createMockPurchases = (): RevenueCatPurchasesPlugin & {
  emitCustomerInfo: (info: RevenueCatCustomerInfo) => void
} => {
  let listener: ((info: RevenueCatCustomerInfo) => void) | undefined
  const emptyInfo: RevenueCatCustomerInfo = {
    activeSubscriptions: [],
    allPurchasedProductIdentifiers: [],
    entitlements: { active: {} },
    managementURL: 'https://apps.apple.com/account/subscriptions',
  }

  return {
    emitCustomerInfo: (info) => listener?.(info),
    configure: vi.fn().mockResolvedValue(undefined),
    getProducts: vi.fn().mockResolvedValue({
      products: [
        {
          identifier: 'pro_monthly',
          title: 'Pro Monthly',
          description: 'Unlimited storage and AI features',
          price: 9.99,
          priceString: '$9.99',
          currencyCode: 'USD',
          subscriptionPeriod: 'P1M',
          introPrice: { priceString: '$0.00' },
        },
      ],
    }),
    purchaseStoreProduct: vi.fn().mockResolvedValue({
      productIdentifier: 'pro_monthly',
      transaction: {
        transactionIdentifier: 'tx_1001',
        productIdentifier: 'pro_monthly',
        purchaseDate: '2026-12-11T12:00:00.000Z',
      },
      customerInfo: {
        activeSubscriptions: ['pro_monthly'],
        allPurchasedProductIdentifiers: ['pro_monthly'],
        entitlements: {
          active: {
            pro: {
              productIdentifier: 'pro_monthly',
              expirationDate: '2027-01-11T12:00:00.000Z',
              isActive: true,
            },
          },
        },
      },
    }),
    restorePurchases: vi.fn().mockResolvedValue({
      customerInfo: {
        activeSubscriptions: ['pro_monthly'],
        allPurchasedProductIdentifiers: ['pro_monthly'],
      },
    }),
    getCustomerInfo: vi.fn().mockResolvedValue({ customerInfo: emptyInfo }),
    showManageSubscriptions: vi.fn().mockResolvedValue(undefined),
    addCustomerInfoUpdateListener: vi.fn().mockImplementation(async (fn) => {
      listener = fn
      return 'listener-1'
    }),
    removeCustomerInfoUpdateListener: vi.fn().mockResolvedValue(undefined),
  }
}

describe('@molecule/app-iap-revenuecat', () => {
  it('initializes with platform SDK key, loads products, completes purchase, and verifies with backend', async () => {
    const plugin = createMockPurchases()
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          valid: true,
          isActive: true,
          plan: 'pro',
          expirationTime: '2027-01-11T12:00:00.000Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const iap = createRevenueCatIAPProvider({
      iosApiKey: 'appl_live_key',
      androidApiKey: 'goog_live_key',
      appUserId: 'user_42',
      platform: 'ios',
      plugin,
      fetch: fetchMock,
    })

    expect(iap.getPlatform()).toBe('ios')
    expect(iap.isAvailable()).toBe(true)

    const readySpy = vi.fn()
    const approvedSpy = vi.fn()
    iap.on('ready', readySpy)
    iap.register([{ id: 'pro_monthly', alias: 'pro', type: 'subscription' }])
    iap.when('pro').approved(approvedSpy)

    await iap.initialize()
    expect(plugin.configure).toHaveBeenCalledWith({
      apiKey: 'appl_live_key',
      appUserID: 'user_42',
    })
    expect(readySpy).toHaveBeenCalledTimes(1)

    await iap.refresh()
    const loaded = iap.get('pro')
    expect(loaded).toMatchObject({
      id: 'pro_monthly',
      alias: 'pro',
      price: '$9.99',
      priceMicros: 9_990_000,
      currency: 'USD',
      subscriptionPeriod: 'monthly',
      canPurchase: true,
      owned: false,
    })

    const result = await iap.order('pro')
    expect(result.success).toBe(true)
    expect(result.transaction?.id).toBe('tx_1001')
    expect(iap.get('pro')?.owned).toBe(true)
    expect(approvedSpy).toHaveBeenCalledTimes(1)

    const verification = await iap.verify(result.product!, 'https://api.example.com/iap/verify')
    expect(verification).toMatchObject({ valid: true, isActive: true, plan: 'pro' })

    const restored = await iap.restore()
    expect(restored.map((p) => p.id)).toEqual(['pro_monthly'])

    iap.destroy()
    await Promise.resolve()
    expect(plugin.removeCustomerInfoUpdateListener).toHaveBeenCalledWith({
      listenerToRemove: 'listener-1',
    })
  })

  it('handles user cancellation cleanly without throwing', async () => {
    const plugin = createMockPurchases()
    vi.mocked(plugin.purchaseStoreProduct).mockRejectedValueOnce({
      code: '1',
      userCancelled: true,
      message: 'Purchase cancelled',
    })

    const iap = createRevenueCatIAPProvider({
      androidApiKey: 'goog_test',
      platform: 'android',
      plugin,
    })
    iap.register([{ id: 'pro_monthly', alias: 'pro', type: 'subscription' }])
    await iap.initialize()
    await iap.refresh()

    const cancelledSpy = vi.fn()
    iap.when('pro').cancelled(cancelledSpy)

    const result = await iap.order('pro')
    expect(result.success).toBe(false)
    expect(result.error?.code).toBe('CANCELLED')
    expect(cancelledSpy).toHaveBeenCalledTimes(1)
  })

  it('marks expired subscriptions as unowned even when still listed in allPurchasedProductIdentifiers, while keeping non-consumables owned', async () => {
    const plugin = createMockPurchases()
    const iap = createRevenueCatIAPProvider({
      iosApiKey: 'appl_live_key',
      platform: 'ios',
      plugin,
    })

    const expiredSpy = vi.fn()
    iap.on('expired', expiredSpy)
    iap.register([
      { id: 'pro_monthly', alias: 'pro', type: 'subscription' },
      { id: 'lifetime_unlock', alias: 'lifetime', type: 'non-consumable' },
    ])

    await iap.initialize()
    await iap.refresh()

    // Active subscription + non-consumable purchase
    plugin.emitCustomerInfo({
      activeSubscriptions: ['pro_monthly'],
      allPurchasedProductIdentifiers: ['pro_monthly', 'lifetime_unlock'],
      entitlements: {
        active: {
          pro: { productIdentifier: 'pro_monthly', isActive: true },
        },
      },
    })
    expect(iap.get('pro')?.owned).toBe(true)
    expect(iap.get('lifetime')?.owned).toBe(true)

    // Subscription expires: gone from activeSubscriptions/entitlements, still in purchase history
    plugin.emitCustomerInfo({
      activeSubscriptions: [],
      allPurchasedProductIdentifiers: ['pro_monthly', 'lifetime_unlock'],
      entitlements: { active: {} },
    })
    expect(iap.get('pro')?.owned).toBe(false)
    expect(iap.get('pro')?.state).toBe('valid')
    expect(expiredSpy).toHaveBeenCalledTimes(1)
    expect(iap.get('lifetime')?.owned).toBe(true)
  })
})
