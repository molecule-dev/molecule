/**
 * Tests for orders: listing (newest first), reading, statuses and line item
 * unit prices.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { orderStatuses } from '../mapping.js'
import { getOrder, listOrders } from '../orders.js'
import {
  callTo,
  invalidIdResponse,
  jsonResponse,
  lineItemRecord,
  listResponse,
  mockFetch,
  orderRecord,
  rejectionOf,
  route,
  useWooTestEnv,
} from './helpers.js'

describe('listOrders', () => {
  useWooTestEnv()

  it('lists newest first and maps an order to the core shape', async () => {
    route({ '/orders': listResponse([orderRecord(727)]) })
    const page = await listOrders()
    expect(page).toEqual({
      orders: [
        {
          id: '727',
          name: '#727',
          email: 'ada@example.com',
          financialStatus: 'paid',
          fulfillmentStatus: 'unfulfilled',
          totalPrice: { amount: '29.35', currencyCode: 'EUR' },
          lineItems: [
            {
              id: '72701',
              title: 'Item 72701',
              quantity: 2,
              sku: 'SKU-72701',
              price: { amount: '10.00', currencyCode: 'EUR' },
            },
          ],
          createdAt: '2026-12-17T15:00:00Z',
        },
      ],
    })
    const params = callTo('/orders').url.searchParams
    expect(params.get('orderby')).toBe('date')
    expect(params.get('order')).toBe('desc')
    expect(params.get('page')).toBe('1')
    expect(params.get('per_page')).toBe('20')
  })

  it('pages with the cursor and passes documented filters', async () => {
    route({ '/orders': listResponse([orderRecord(1)], 4) })
    const page = await listOrders({
      cursor: 'page:3',
      limit: 50,
      query: 'status=completed&customer=7',
    })
    expect(page.nextCursor).toBe('page:4')
    const params = callTo('/orders').url.searchParams
    expect(params.get('page')).toBe('3')
    expect(params.get('per_page')).toBe('50')
    expect(params.get('status')).toBe('completed')
    expect(params.get('customer')).toBe('7')
  })

  it('refuses to reorder before any request', async () => {
    await expect(listOrders({ query: 'order=asc' })).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('uses the custom order number and decodes line item names', async () => {
    route({
      '/orders': listResponse([
        orderRecord(5, {
          number: 'WC-1005',
          line_items: [lineItemRecord(1, { name: 'Tee &amp; Cap', sku: '' })],
        }),
        orderRecord(6, { number: 1006 }),
        orderRecord(7, { number: '' }),
      ]),
    })
    const { orders } = await listOrders()
    expect(orders.map((order) => order.name)).toEqual(['#WC-1005', '#1006', '#7'])
    expect(orders[0]?.lineItems[0]?.title).toBe('Tee & Cap')
    expect(orders[0]?.lineItems[0]).not.toHaveProperty('sku')
  })

  it('omits the email of an order without one', async () => {
    route({
      '/orders': listResponse([
        orderRecord(1, { billing: { email: '' } }),
        orderRecord(2, { billing: null }),
      ]),
    })
    const { orders } = await listOrders()
    expect(orders[0]).not.toHaveProperty('email')
    expect(orders[1]).not.toHaveProperty('email')
  })

  describe('line item unit price (before discounts)', () => {
    /**
     * Lists one order with one line item and returns that item's price.
     * @param item - Line item overrides.
     * @param order - Order overrides.
     * @returns The unit price amount.
     */
    const unitPrice = async (
      item: Record<string, unknown>,
      order: Record<string, unknown> = {},
    ): Promise<string | undefined> => {
      route({
        '/orders': listResponse([
          orderRecord(1, { ...order, line_items: [lineItemRecord(1, item)] }),
        ]),
      })
      const { orders } = await listOrders()
      return orders[0]?.lineItems[0]?.price.amount
    }

    it('is subtotal / quantity, ignoring the discounted total', async () => {
      expect(await unitPrice({ quantity: 4, subtotal: '40.00', total: '30.00' })).toBe('10.00')
    })

    it('adds the subtotal tax when the store prices include tax', async () => {
      expect(
        await unitPrice(
          { quantity: 3, subtotal: '24.79', subtotal_tax: '5.21' },
          { prices_include_tax: true },
        ),
      ).toBe('10.00')
      expect(
        await unitPrice(
          { quantity: 1, subtotal: '8.26', subtotal_tax: '' },
          { prices_include_tax: true },
        ),
      ).toBe('8.26')
    })

    it('rounds to the cent when the quantity does not divide evenly', async () => {
      expect(await unitPrice({ quantity: 3, subtotal: '10.00' })).toBe('3.33')
    })

    it('is the subtotal for a zero quantity', async () => {
      expect(await unitPrice({ quantity: 0, subtotal: '0.00' })).toBe('0.00')
    })

    it('throws for a missing subtotal or a fractional quantity', async () => {
      route({
        '/orders': listResponse([
          orderRecord(1, { line_items: [lineItemRecord(1, { subtotal: null })] }),
        ]),
      })
      expect(((await rejectionOf(() => listOrders())) as Error).message).toContain(
        'orders[0].line_items[0].subtotal is not a decimal amount',
      )
      route({
        '/orders': listResponse([
          orderRecord(1, { line_items: [lineItemRecord(1, { quantity: 1.5 })] }),
        ]),
      })
      expect(((await rejectionOf(() => listOrders())) as Error).message).toContain(
        'orders[0].line_items[0].quantity is not a whole number',
      )
    })
  })

  it.each([
    ['currency', { currency: 'euro' }, 'orders[0].currency is not an ISO 4217 code'],
    ['total', { total: '' }, 'orders[0].total is not a decimal amount'],
    ['status', { status: '' }, 'orders[0].status is not a string'],
    ['line items', { line_items: null }, 'orders[0].line_items is not a list'],
  ])('throws for a bad %s', async (_label, overrides, message) => {
    route({ '/orders': listResponse([orderRecord(1, overrides)]) })
    expect(((await rejectionOf(() => listOrders())) as Error).message).toContain(message)
  })
})

describe('orderStatuses', () => {
  useWooTestEnv()

  it.each([
    ['pending', false, false, 'pending', 'unfulfilled'],
    ['on-hold', false, false, 'pending', 'unfulfilled'],
    ['checkout-draft', false, false, 'pending', 'unfulfilled'],
    ['processing', false, true, 'paid', 'unfulfilled'],
    ['processing', true, true, 'partially_refunded', 'unfulfilled'],
    ['completed', false, true, 'paid', 'fulfilled'],
    ['completed', true, true, 'partially_refunded', 'fulfilled'],
    ['refunded', true, true, 'refunded', undefined],
    ['cancelled', false, false, 'voided', undefined],
    ['failed', false, false, 'failed', undefined],
    ['shipped', false, true, 'paid', undefined],
    ['shipped', true, true, 'partially_refunded', undefined],
    ['awaiting-quote', false, false, 'pending', undefined],
  ])(
    'maps %s (refunds: %s, paid: %s) to %s / %s',
    (status, refunded, paid, financial, fulfillment) => {
      expect(orderStatuses(status, refunded, paid)).toEqual({
        financialStatus: financial,
        fulfillmentStatus: fulfillment,
      })
    },
  )

  it('reads refunds and the payment date from the order', async () => {
    route({
      '/orders': listResponse([
        orderRecord(1, { status: 'completed', refunds: [{ id: 9, total: '-5.00' }] }),
        orderRecord(2, { status: 'shipped', date_paid_gmt: null }),
      ]),
    })
    const { orders } = await listOrders()
    expect(orders[0]).toMatchObject({
      financialStatus: 'partially_refunded',
      fulfillmentStatus: 'fulfilled',
    })
    expect(orders[1]?.financialStatus).toBe('pending')
    expect(orders[1]).not.toHaveProperty('fulfillmentStatus')
  })
})

describe('getOrder', () => {
  useWooTestEnv()

  it('reads an order by id', async () => {
    route({ '/orders/727': jsonResponse(200, orderRecord(727)) })
    await expect(getOrder('727')).resolves.toMatchObject({ id: '727', name: '#727' })
  })

  it('accepts the numeric id an untyped webhook payload carries', async () => {
    route({ '/orders/727': jsonResponse(200, orderRecord(727)) })
    await expect(getOrder(727 as never)).resolves.toMatchObject({ id: '727' })
  })

  it('resolves null for a missing order', async () => {
    route({ '/orders/9': invalidIdResponse('woocommerce_rest_shop_order_invalid_id') })
    await expect(getOrder('9')).resolves.toBeNull()
  })

  it('resolves null without a request for an order number or other non-id', async () => {
    for (const id of ['#1001', 'WC-1001', '0', 'ada@example.com']) {
      await expect(getOrder(id)).resolves.toBeNull()
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
