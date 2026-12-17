/**
 * Tests for the commerce platform bond accessors, against the real
 * `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as commerce from '../index.js'
import {
  BOND_TYPE,
  getCustomer,
  getOrder,
  getProduct,
  getProvider,
  hasProvider,
  listOrders,
  listProducts,
  requireProvider,
  setProvider,
} from '../provider.js'
import type {
  CommerceCustomer,
  CommerceOrder,
  CommercePlatformProvider,
  CommerceProduct,
} from '../types.js'

const product: CommerceProduct = {
  id: 'gid://shopify/Product/1',
  handle: 'classic-tee',
  title: 'Classic Tee',
  status: 'active',
  variants: [
    {
      id: 'gid://shopify/ProductVariant/11',
      title: 'Small',
      sku: 'TEE-S',
      price: { amount: '19.99', currencyCode: 'USD' },
      inventoryQuantity: 4,
    },
  ],
  images: [],
  tags: [],
}

const order: CommerceOrder = {
  id: 'gid://shopify/Order/2',
  name: '#1001',
  email: 'ada@example.com',
  financialStatus: 'paid',
  fulfillmentStatus: 'unfulfilled',
  totalPrice: { amount: '39.98', currencyCode: 'USD' },
  lineItems: [
    {
      id: 'gid://shopify/LineItem/21',
      title: 'Classic Tee',
      quantity: 2,
      sku: 'TEE-S',
      price: { amount: '19.99', currencyCode: 'USD' },
    },
  ],
  createdAt: '2026-12-17T15:00:00Z',
}

const customer: CommerceCustomer = {
  id: 'gid://shopify/Customer/3',
  email: 'ada@example.com',
  firstName: 'Ada',
  lastName: 'Lovelace',
  tags: ['vip'],
}

const createMockProvider = (
  overrides: Partial<CommercePlatformProvider> = {},
): CommercePlatformProvider => ({
  name: 'mock',
  listProducts: vi
    .fn<CommercePlatformProvider['listProducts']>()
    .mockResolvedValue({ products: [product], nextCursor: 'next-products' }),
  getProduct: vi.fn<CommercePlatformProvider['getProduct']>().mockResolvedValue(product),
  listOrders: vi
    .fn<CommercePlatformProvider['listOrders']>()
    .mockResolvedValue({ orders: [order] }),
  getOrder: vi.fn<CommercePlatformProvider['getOrder']>().mockResolvedValue(order),
  getCustomer: vi.fn<CommercePlatformProvider['getCustomer']>().mockResolvedValue(customer),
  ...overrides,
})

describe('@molecule/api-commerce-platform provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'commerce-platform' bond type", () => {
    expect(BOND_TYPE).toBe('commerce-platform')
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

    it('requireProvider throws an error naming the commerce-platform bond', () => {
      expect(() => requireProvider()).toThrow(/commerce-platform/)
    })

    it('every convenience function rejects instead of resolving a fake result', async () => {
      await expect(listProducts()).rejects.toThrow(/commerce-platform/)
      await expect(getProduct('gid://shopify/Product/1')).rejects.toThrow(/commerce-platform/)
      await expect(listOrders()).rejects.toThrow(/commerce-platform/)
      await expect(getOrder('gid://shopify/Order/2')).rejects.toThrow(/commerce-platform/)
      await expect(getCustomer('gid://shopify/Customer/3')).rejects.toThrow(/commerce-platform/)
    })

    it('validateBonds reports the missing commerce-platform bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*commerce-platform/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
      expect(requireProvider().name).toBe('mock')
    })

    it('satisfies validateBonds', () => {
      setProvider(createMockProvider())
      expect(() => validateBonds()).not.toThrow()
    })

    it('replaces the previous provider when bonded again', () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      setProvider(second)

      expect(requireProvider()).toBe(second)
    })

    it('listProducts passes the options unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const options = { limit: 5, cursor: 'abc', query: 'status:active' }

      await expect(listProducts(options)).resolves.toEqual({
        products: [product],
        nextCursor: 'next-products',
      })
      expect(provider.listProducts).toHaveBeenCalledOnce()
      expect(provider.listProducts).toHaveBeenCalledWith(options)
    })

    it('listProducts passes undefined through when called without options', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await listProducts()
      expect(provider.listProducts).toHaveBeenCalledWith(undefined)
    })

    it('getProduct delegates the id and returns the product', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getProduct('gid://shopify/Product/1')).resolves.toBe(product)
      expect(provider.getProduct).toHaveBeenCalledWith('gid://shopify/Product/1')
    })

    it('listOrders passes the options unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(listOrders({ limit: 10 })).resolves.toEqual({ orders: [order] })
      expect(provider.listOrders).toHaveBeenCalledWith({ limit: 10 })
    })

    it('getOrder delegates the id and returns the order', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getOrder('gid://shopify/Order/2')).resolves.toBe(order)
      expect(provider.getOrder).toHaveBeenCalledWith('gid://shopify/Order/2')
    })

    it('getCustomer delegates the id and returns the customer', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getCustomer('gid://shopify/Customer/3')).resolves.toBe(customer)
      expect(provider.getCustomer).toHaveBeenCalledWith('gid://shopify/Customer/3')
    })

    it('passes a null "not found" through instead of throwing', async () => {
      setProvider(
        createMockProvider({
          getProduct: vi.fn<CommercePlatformProvider['getProduct']>().mockResolvedValue(null),
          getOrder: vi.fn<CommercePlatformProvider['getOrder']>().mockResolvedValue(null),
          getCustomer: vi.fn<CommercePlatformProvider['getCustomer']>().mockResolvedValue(null),
        }),
      )

      await expect(getProduct('gid://shopify/Product/404')).resolves.toBeNull()
      await expect(getOrder('gid://shopify/Order/404')).resolves.toBeNull()
      await expect(getCustomer('gid://shopify/Customer/404')).resolves.toBeNull()
    })

    it('propagates a provider failure unchanged', async () => {
      const failure = new Error('platform unreachable')
      setProvider(
        createMockProvider({
          listOrders: vi.fn<CommercePlatformProvider['listOrders']>().mockRejectedValue(failure),
        }),
      )

      await expect(listOrders()).rejects.toBe(failure)
    })
  })

  it('exports the accessors and convenience functions from the package barrel', () => {
    expect(commerce.BOND_TYPE).toBe('commerce-platform')
    for (const name of [
      'setProvider',
      'getProvider',
      'hasProvider',
      'requireProvider',
      'listProducts',
      'getProduct',
      'listOrders',
      'getOrder',
      'getCustomer',
    ] as const) {
      expect(typeof commerce[name], name).toBe('function')
    }
  })
})
