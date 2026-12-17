/**
 * Orders: list (newest first) and read, with every line item.
 *
 * @module
 */

import type {
  CommerceListOptions,
  CommerceOrder,
  CommerceOrderPage,
} from '@molecule/api-commerce-platform'

import { wooGet, wooGetOrNull } from './client.js'
import { toWooId } from './ids.js'
import { mapOrder, requireList } from './mapping.js'
import { listParams, nextCursor, WOOCOMMERCE_ORDER_FILTERS } from './search.js'

/**
 * Lists one page of orders, newest first (by creation date).
 * @param options - Page size (1–100, default 20), cursor and `query` filters.
 * @returns The orders, each with every line item, and the next page's cursor.
 */
export const listOrders = async (options?: CommerceListOptions): Promise<CommerceOrderPage> => {
  const operation = 'listOrders'
  const { page, perPage, params } = listParams(operation, options, WOOCOMMERCE_ORDER_FILTERS)
  params.set('orderby', 'date')
  params.set('order', 'desc')
  const result = await wooGet({ operation, path: '/orders', params })
  const list = requireList(operation, result.data, 'orders')
  const orders = list.map((node, index) => mapOrder(operation, node, `orders[${index}]`))
  const cursor = nextCursor({ page, perPage, count: list.length }, result.headers)
  return { orders, ...(cursor ? { nextCursor: cursor } : {}) }
}

/**
 * Reads one order, with every line item.
 * @param id - The order id (`'123'`) — not the order number shown to customers.
 * @returns The order, or `null` when no order has that id.
 */
export const getOrder = async (id: string): Promise<CommerceOrder | null> => {
  const operation = 'getOrder'
  const orderId = toWooId(id)
  if (!orderId) return null
  const result = await wooGetOrNull({ operation, path: `/orders/${orderId}` })
  return result ? mapOrder(operation, result.data, 'order') : null
}
