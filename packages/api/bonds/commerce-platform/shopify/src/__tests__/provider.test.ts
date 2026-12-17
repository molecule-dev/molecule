/**
 * Tests for the provider object, its secret definitions, and bonding it
 * through the real `@molecule/api-commerce-platform` core.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  getCustomer,
  getOrder,
  getProduct,
  listOrders,
  listProducts,
  requireProvider,
  setProvider,
} from '@molecule/api-commerce-platform'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as shopify from '../index.js'
import {
  connection,
  customerNode,
  dataResponse,
  orderNode,
  productNode,
  respondWith,
  useShopifyTestEnv,
} from './helpers.js'

describe('provider', () => {
  it("is named 'shopify' and implements every interface method", () => {
    expect(shopify.provider.name).toBe('shopify')
    for (const method of [
      'listProducts',
      'getProduct',
      'listOrders',
      'getOrder',
      'getCustomer',
    ] as const) {
      expect(typeof shopify.provider[method], method).toBe('function')
    }
  })

  describe('bonded through the core', () => {
    useShopifyTestEnv()

    afterEach(() => {
      unbond(BOND_TYPE)
    })

    it('serves every core convenience function', async () => {
      setProvider(shopify.provider)
      respondWith(
        dataResponse({ shop: { currencyCode: 'USD' }, products: connection([productNode(1)]) }),
        dataResponse({ shop: { currencyCode: 'USD' }, product: productNode(1) }),
        dataResponse({ orders: connection([orderNode(2)]) }),
        dataResponse({ order: orderNode(2) }),
        dataResponse({ customer: customerNode() }),
      )

      expect(requireProvider().name).toBe('shopify')
      expect((await listProducts()).products[0]?.handle).toBe('product-1')
      expect((await getProduct('1'))?.title).toBe('Product 1')
      expect((await listOrders()).orders[0]?.name).toBe('#1002')
      expect((await getOrder('2'))?.totalPrice).toEqual({ amount: '20.0', currencyCode: 'USD' })
      expect((await getCustomer('7'))?.email).toBe('ada@example.com')
    })
  })
})

describe('secret definitions', () => {
  const byKey = Object.fromEntries(
    shopify.commercePlatformShopifySecretDefinitions.map((definition) => [
      definition.key,
      definition,
    ]),
  )

  it('declares every environment variable the bond reads', () => {
    expect(Object.keys(byKey).sort()).toEqual([
      'SHOPIFY_ACCESS_TOKEN',
      'SHOPIFY_API_VERSION',
      'SHOPIFY_BASE_URL',
      'SHOPIFY_CLIENT_ID',
      'SHOPIFY_CLIENT_SECRET',
      'SHOPIFY_STORE_DOMAIN',
      'SHOPIFY_WEBHOOK_SECRET',
    ])
  })

  it('requires only the store domain; the two credential options are each optional', () => {
    expect(byKey.SHOPIFY_STORE_DOMAIN?.required).toBe(true)
    for (const key of Object.keys(byKey).filter((key) => key !== 'SHOPIFY_STORE_DOMAIN')) {
      expect(byKey[key]?.required, key).toBe(false)
    }
    expect(byKey.SHOPIFY_ACCESS_TOKEN?.description).toMatch(
      /One of this or SHOPIFY_CLIENT_ID \+ SHOPIFY_CLIENT_SECRET must be set/,
    )
  })

  it('registers the definitions at import time', () => {
    expect(getSecretDefinition('SHOPIFY_STORE_DOMAIN')?.example).toBe('my-store.myshopify.com')
    expect(getSecretDefinition('SHOPIFY_CLIENT_SECRET')).toBeDefined()
  })

  it('gives every pattern an example that matches it', () => {
    for (const definition of shopify.commercePlatformShopifySecretDefinitions) {
      if (!definition.pattern) continue
      expect(new RegExp(definition.pattern).test(definition.example ?? ''), definition.key).toBe(
        true,
      )
    }
    const domainPattern = new RegExp(byKey.SHOPIFY_STORE_DOMAIN?.pattern ?? '^$')
    expect(domainPattern.test('https://my-store.myshopify.com')).toBe(false)
    expect(domainPattern.test('my-store.myshopify.com/')).toBe(false)
  })

  it('gives every definition a description and an https help URL', () => {
    for (const definition of shopify.commercePlatformShopifySecretDefinitions) {
      expect(definition.description.length, definition.key).toBeGreaterThan(40)
      expect(definition.helpUrl, definition.key).toMatch(/^https:\/\//)
    }
  })
})
