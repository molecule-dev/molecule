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

import * as woocommerce from '../index.js'
import {
  currencyResponse,
  customerRecord,
  jsonResponse,
  listResponse,
  orderRecord,
  productRecord,
  route,
  useWooTestEnv,
} from './helpers.js'

describe('provider', () => {
  it("is named 'woocommerce' and implements every interface method", () => {
    expect(woocommerce.provider.name).toBe('woocommerce')
    for (const method of [
      'listProducts',
      'getProduct',
      'listOrders',
      'getOrder',
      'getCustomer',
    ] as const) {
      expect(typeof woocommerce.provider[method], method).toBe('function')
    }
  })

  describe('bonded through the core', () => {
    useWooTestEnv()

    afterEach(() => {
      unbond(BOND_TYPE)
    })

    it('serves every core convenience function', async () => {
      setProvider(woocommerce.provider)
      expect(requireProvider()).toBe(woocommerce.provider)
      route({
        '/products': listResponse([productRecord(1)]),
        '/products/1': jsonResponse(200, productRecord(1)),
        '/orders': listResponse([orderRecord(2)]),
        '/orders/2': jsonResponse(200, orderRecord(2)),
        '/customers/7': jsonResponse(200, customerRecord()),
        '/data/currencies/current': currencyResponse(),
      })

      expect((await listProducts()).products[0]?.id).toBe('1')
      expect((await getProduct('1'))?.title).toBe('Product 1')
      expect((await listOrders()).orders[0]?.name).toBe('#2')
      expect((await getOrder('2'))?.totalPrice).toEqual({ amount: '29.35', currencyCode: 'EUR' })
      expect((await getCustomer('7'))?.email).toBe('ada@example.com')
    })
  })
})

describe('secret definitions', () => {
  it('registers every key the bond reads, with the right required flags', () => {
    const byKey = new Map(
      woocommerce.commercePlatformWooCommerceSecretDefinitions.map((definition) => [
        definition.key,
        definition,
      ]),
    )
    expect([...byKey.keys()]).toEqual([
      'WOOCOMMERCE_URL',
      'WOOCOMMERCE_CONSUMER_KEY',
      'WOOCOMMERCE_CONSUMER_SECRET',
      'WOOCOMMERCE_WEBHOOK_SECRET',
      'WOOCOMMERCE_BASE_URL',
    ])
    expect(byKey.get('WOOCOMMERCE_URL')?.required).toBe(true)
    expect(byKey.get('WOOCOMMERCE_CONSUMER_KEY')?.required).toBe(true)
    expect(byKey.get('WOOCOMMERCE_CONSUMER_SECRET')?.required).toBe(true)
    expect(byKey.get('WOOCOMMERCE_WEBHOOK_SECRET')?.required).toBe(false)
    expect(byKey.get('WOOCOMMERCE_BASE_URL')?.required).toBe(false)
    for (const definition of byKey.values()) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
      expect(definition.description.length).toBeGreaterThan(40)
      expect(definition.helpUrl).toMatch(/^https:\/\//)
    }
  })

  it('patterns accept their own examples and the values the bond accepts', () => {
    const pattern = (key: string): RegExp =>
      new RegExp(
        woocommerce.commercePlatformWooCommerceSecretDefinitions.find(
          (definition) => definition.key === key,
        )?.pattern ?? '',
      )
    const url = pattern('WOOCOMMERCE_URL')
    for (const value of [
      'https://shop.example.com',
      'https://example.com/store',
      'http://localhost:8080',
      'http://127.0.0.1/wp',
      'http://[::1]:8888',
    ]) {
      expect(url.test(value), value).toBe(true)
    }
    for (const value of [
      'http://shop.example.com',
      'shop.example.com',
      'https://' + 'u:p' + '@shop.example.com',
    ]) {
      expect(url.test(value), value).toBe(false)
    }
    expect(
      pattern('WOOCOMMERCE_CONSUMER_KEY').test('ck_' + '0000000000000000000000000000000000000000'),
    ).toBe(true)
    expect(
      pattern('WOOCOMMERCE_CONSUMER_KEY').test('cs_' + '0000000000000000000000000000000000000000'),
    ).toBe(false)
    expect(
      pattern('WOOCOMMERCE_CONSUMER_SECRET').test(
        'cs_' + '0000000000000000000000000000000000000000',
      ),
    ).toBe(true)
  })
})

describe('package exports', () => {
  it('exports the helpers and constants the module docs name', () => {
    expect(woocommerce.provider).toBeTypeOf('object')
    for (const name of [
      'verifyWebhookSignature',
      'isWebhookPing',
      'quoteSearchValue',
      'WooCommerceApiError',
      'resetWooCommerceCurrencyCache',
      'wooGet',
      'wooGetOrNull',
    ] as const) {
      expect(typeof woocommerce[name], name).toBe('function')
    }
    expect(woocommerce.WOOCOMMERCE_API_PATH).toBe('/wp-json/wc/v3')
    expect(woocommerce.WOOCOMMERCE_PAGE_MAX).toBe(100)
    expect(woocommerce.WOOCOMMERCE_DEFAULT_PAGE_SIZE).toBe(20)
    expect(woocommerce.WOOCOMMERCE_PRODUCT_FILTERS).toContain('status')
    expect(woocommerce.WOOCOMMERCE_ORDER_FILTERS).not.toContain('orderby')
  })
})
