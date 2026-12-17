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

import { shopifyGraphql } from './client.js'
import { toShopifyGid } from './ids.js'
import { mapLineItem, mapOrder, readPage } from './mapping.js'
import { listVariables } from './options.js'
import { readRemaining } from './paging.js'
import {
  GET_LINE_ITEMS_FIRST,
  GET_ORDER,
  LIST_LINE_ITEMS_FIRST,
  LIST_ORDERS,
  ORDER_LINE_ITEMS_PAGE,
  ORDER_PAGE_MAX,
} from './queries.js'

/**
 * Maps an order node and reads its remaining line items, if any.
 * @param operation - The provider operation.
 * @param node - The `Order` node.
 * @param where - Its path, for errors.
 * @returns The complete order, or `null` when it was deleted meanwhile.
 */
const completeOrder = async (
  operation: string,
  node: unknown,
  where: string,
): Promise<CommerceOrder | null> => {
  const { order, lineItemsCursor } = mapOrder(operation, node, where)
  if (lineItemsCursor === undefined) return order
  const rest = await readRemaining({
    operation,
    query: ORDER_LINE_ITEMS_PAGE,
    root: 'order',
    field: 'lineItems',
    id: order.id,
    first: GET_LINE_ITEMS_FIRST,
    after: lineItemsCursor,
    map: (item, path) => mapLineItem(operation, item, path),
  })
  return rest === null ? null : { ...order, lineItems: [...order.lineItems, ...rest] }
}

/**
 * Lists one page of orders, newest first (by processed time).
 * @param options - Page size (1–20, default 20), cursor and search query.
 * @returns The orders, each with every line item, and the next page's cursor.
 */
export const listOrders = async (options?: CommerceListOptions): Promise<CommerceOrderPage> => {
  const operation = 'listOrders'
  const { first, after, query } = listVariables(operation, options, ORDER_PAGE_MAX)
  const data = await shopifyGraphql({
    operation,
    query: LIST_ORDERS,
    variables: { first, after, query, lineItemsFirst: LIST_LINE_ITEMS_FIRST },
  })
  const page = readPage(operation, data.orders, 'orders')
  const orders: CommerceOrder[] = []
  for (const [index, node] of page.nodes.entries()) {
    const order = await completeOrder(operation, node, `orders.nodes[${index}]`)
    if (order) orders.push(order)
  }
  return { orders, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }
}

/**
 * Reads one order with every line item.
 * @param id - The order's global id (`gid://shopify/Order/123`) or numeric id.
 * @returns The order, or `null` when none has that id (or the id cannot name an order).
 */
export const getOrder = async (id: string): Promise<CommerceOrder | null> => {
  const operation = 'getOrder'
  const gid = toShopifyGid(id, 'Order')
  if (!gid) return null
  const data = await shopifyGraphql({
    operation,
    query: GET_ORDER,
    variables: { id: gid, lineItemsFirst: GET_LINE_ITEMS_FIRST },
  })
  if (data.order === null || data.order === undefined) return null
  return completeOrder(operation, data.order, 'order')
}
