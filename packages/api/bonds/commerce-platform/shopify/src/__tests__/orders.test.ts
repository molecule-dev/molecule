/**
 * Tests for listOrders / getOrder and getCustomer: variables, mapping,
 * completion of line items past the first page, and not-found handling.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { provider, ShopifyApiError } from '../index.js'
import {
  GET_CUSTOMER,
  GET_LINE_ITEMS_FIRST,
  GET_ORDER,
  LIST_LINE_ITEMS_FIRST,
  LIST_ORDERS,
  ORDER_LINE_ITEMS_PAGE,
  ORDER_PAGE_MAX,
} from '../queries.js'
import {
  callAt,
  connection,
  customerNode,
  dataResponse,
  lineItemNode,
  mockFetch,
  orderNode,
  rejectionOf,
  respondWith,
  useShopifyTestEnv,
} from './helpers.js'

describe('listOrders', () => {
  useShopifyTestEnv()

  it('maps a page of orders', async () => {
    respondWith(dataResponse({ orders: connection([orderNode(1)], 'orders-2') }))

    await expect(provider.listOrders()).resolves.toEqual({
      orders: [
        {
          id: 'gid://shopify/Order/1',
          name: '#1001',
          email: 'ada@example.com',
          financialStatus: 'paid',
          fulfillmentStatus: 'unfulfilled',
          totalPrice: { amount: '20.0', currencyCode: 'USD' },
          lineItems: [
            {
              id: 'gid://shopify/LineItem/101',
              title: 'Item 101',
              quantity: 2,
              sku: 'SKU-101',
              price: { amount: '10.0', currencyCode: 'USD' },
            },
          ],
          createdAt: '2026-12-17T15:00:00Z',
        },
      ],
      nextCursor: 'orders-2',
    })
  })

  it('asks for the newest orders first, with paging and query as variables', async () => {
    respondWith(dataResponse({ orders: connection([]) }))

    await provider.listOrders({ limit: 50, cursor: 'c1', query: 'financial_status:paid' })

    expect(callAt(0).query).toBe(LIST_ORDERS)
    expect(LIST_ORDERS).toMatch(/sortKey: PROCESSED_AT, reverse: true/)
    expect(callAt(0).variables).toEqual({
      first: ORDER_PAGE_MAX,
      after: 'c1',
      query: 'financial_status:paid',
      lineItemsFirst: LIST_LINE_ITEMS_FIRST,
    })
  })

  it('lower-cases display statuses and omits absent ones', async () => {
    respondWith(
      dataResponse({
        orders: connection([
          orderNode(1, {
            displayFinancialStatus: 'PARTIALLY_REFUNDED',
            displayFulfillmentStatus: 'PARTIALLY_FULFILLED',
          }),
          orderNode(2, { displayFinancialStatus: null, email: null, createdAt: null }),
        ]),
      }),
    )

    const { orders } = await provider.listOrders()

    expect(orders[0]?.financialStatus).toBe('partially_refunded')
    expect(orders[0]?.fulfillmentStatus).toBe('partially_fulfilled')
    expect(orders[1]).not.toHaveProperty('financialStatus')
    expect(orders[1]).not.toHaveProperty('email')
    expect(orders[1]).not.toHaveProperty('createdAt')
  })

  it('completes an order whose line items span several pages', async () => {
    const firstPage = Array.from({ length: LIST_LINE_ITEMS_FIRST }, (_, i) => lineItemNode(i + 1))
    respondWith(
      dataResponse({
        orders: connection([orderNode(1, { lineItems: connection(firstPage, 'items-2') })]),
      }),
      dataResponse({ order: { lineItems: connection([lineItemNode(11, { sku: null })]) } }),
    )

    const { orders } = await provider.listOrders()

    expect(orders[0]?.lineItems).toHaveLength(LIST_LINE_ITEMS_FIRST + 1)
    expect(orders[0]?.lineItems.at(-1)).toEqual({
      id: 'gid://shopify/LineItem/11',
      title: 'Item 11',
      quantity: 2,
      price: { amount: '10.0', currencyCode: 'USD' },
    })
    expect(callAt(1).query).toBe(ORDER_LINE_ITEMS_PAGE)
    expect(callAt(1).variables).toEqual({
      id: 'gid://shopify/Order/1',
      first: GET_LINE_ITEMS_FIRST,
      after: 'items-2',
    })
  })

  it('rejects a line item without an integer quantity', async () => {
    respondWith(
      dataResponse({
        orders: connection([
          orderNode(1, { lineItems: connection([lineItemNode(1, { quantity: '2' })]) }),
        ]),
      }),
    )

    const error = await rejectionOf(() => provider.listOrders())
    expect(error).toBeInstanceOf(ShopifyApiError)
    expect((error as Error).message).toMatch(/lineItems\.nodes\[0\]\.quantity is not an integer/)
  })

  it('rejects an order without a shop-currency total', async () => {
    respondWith(dataResponse({ orders: connection([orderNode(1, { totalPriceSet: {} })]) }))

    await expect(provider.listOrders()).rejects.toThrow(/totalPriceSet\.shopMoney is not an object/)
  })
})

describe('getOrder', () => {
  useShopifyTestEnv()

  it('reads an order by numeric or global id', async () => {
    respondWith(dataResponse({ order: orderNode(9) }), dataResponse({ order: orderNode(9) }))

    await expect(provider.getOrder('9')).resolves.toMatchObject({ id: 'gid://shopify/Order/9' })
    await provider.getOrder('gid://shopify/Order/9')

    expect(callAt(0).query).toBe(GET_ORDER)
    expect(callAt(0).variables).toEqual({
      id: 'gid://shopify/Order/9',
      lineItemsFirst: GET_LINE_ITEMS_FIRST,
    })
    expect(callAt(1).variables?.id).toBe('gid://shopify/Order/9')
  })

  it('returns null when Shopify has no such order', async () => {
    respondWith(dataResponse({ order: null }))
    await expect(provider.getOrder('gid://shopify/Order/404')).resolves.toBeNull()
  })

  it.each(['#1001', '1001.5', 'gid://shopify/Product/9', 'ada@example.com'])(
    'returns null without a request for %j',
    async (id) => {
      await expect(provider.getOrder(id)).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('returns null when the order is deleted while its line items are completed', async () => {
    respondWith(
      dataResponse({ order: orderNode(9, { lineItems: connection([], 'more') }) }),
      dataResponse({ order: null }),
    )
    await expect(provider.getOrder('9')).resolves.toBeNull()
  })
})

describe('getCustomer', () => {
  useShopifyTestEnv()

  it('maps the default email address and phone number', async () => {
    respondWith(dataResponse({ customer: customerNode() }))

    await expect(provider.getCustomer('gid://shopify/Customer/7')).resolves.toEqual({
      id: 'gid://shopify/Customer/7',
      email: 'ada@example.com',
      firstName: 'Ada',
      lastName: 'Lovelace',
      phone: '+14155550100',
      tags: ['vip'],
    })
    expect(callAt(0).query).toBe(GET_CUSTOMER)
    expect(callAt(0).variables).toEqual({ id: 'gid://shopify/Customer/7' })
  })

  it('omits contact fields the customer does not have', async () => {
    respondWith(
      dataResponse({
        customer: customerNode({
          defaultEmailAddress: null,
          defaultPhoneNumber: null,
          firstName: null,
          lastName: '',
          tags: [],
        }),
      }),
    )

    await expect(provider.getCustomer('7')).resolves.toEqual({
      id: 'gid://shopify/Customer/7',
      tags: [],
    })
  })

  it('returns null when Shopify has no such customer', async () => {
    respondWith(dataResponse({ customer: null }))
    await expect(provider.getCustomer('7')).resolves.toBeNull()
  })

  it('returns null without a request for an id that cannot name a customer', async () => {
    await expect(provider.getCustomer('ada@example.com')).resolves.toBeNull()
    await expect(provider.getCustomer('gid://shopify/Order/7')).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects a malformed email address object', async () => {
    respondWith(
      dataResponse({ customer: customerNode({ defaultEmailAddress: 'ada@example.com' }) }),
    )
    await expect(provider.getCustomer('7')).rejects.toThrow(
      /customer\.defaultEmailAddress is not an object/,
    )
  })
})
