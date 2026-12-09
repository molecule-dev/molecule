/**
 * Order utility functions for converting database rows and computing totals.
 *
 * @module
 */

import type { OrderBy } from '@molecule/api-database'

import type {
  Address,
  Order,
  OrderEvent,
  OrderEventRow,
  OrderItem,
  OrderItemRow,
  OrderRow,
} from './types.js'

/**
 * The order an order's line items are read in: the order the customer submitted
 * them in.
 *
 * `findMany` returns rows in whatever order the database's plan produces, and
 * `where: [{ field: 'orderId', … }]` hits `idx_order_items_orderId` — so without
 * this, `Order.items` comes back in the index's order instead of the submitted
 * one. `position` is written from the array index at create time; `id` breaks
 * the tie for rows written before the column existed (they all defaulted to
 * `0`), which a spec asserting `items[0]` otherwise leaves to the database.
 */
export const ORDER_ITEMS_IN_ORDER: readonly OrderBy[] = [
  { field: 'position', direction: 'asc' },
  { field: 'id', direction: 'asc' },
]

/**
 * Converts a database order-item row into a typed {@link OrderItem}.
 * @param row - The raw database row.
 * @returns The deserialized order item.
 */
export function toOrderItem(row: OrderItemRow): OrderItem {
  const item: OrderItem = {
    id: row.id,
    productId: row.productId,
    name: row.name,
    price: Number(row.price),
    quantity: row.quantity,
  }
  if (row.variantId) item.variantId = row.variantId
  if (row.image) item.image = row.image
  return item
}

/**
 * Converts a database order-event row into a typed {@link OrderEvent}.
 * @param row - The raw database row.
 * @returns The deserialized order event.
 */
export function toOrderEvent(row: OrderEventRow): OrderEvent {
  const event: OrderEvent = {
    id: row.id,
    orderId: row.orderId,
    status: row.status,
    createdAt: row.createdAt,
  }
  const metadata = parseOrderObject(row.metadata)
  if (metadata) event.metadata = metadata
  return event
}

/**
 * Decode optional JSON from a SQLite text or PostgreSQL JSONB column.
 * @param raw - The value read from storage.
 * @returns The stored object, when valid.
 */
function parseOrderObject<T extends object = Record<string, unknown>>(raw: unknown): T | undefined {
  let value: unknown = raw
  try {
    if (typeof raw === 'string') value = JSON.parse(raw)
  } catch (_error) {
    return undefined
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as T)
    : undefined
}

/**
 * Assembles a full {@link Order} object from a database order row and item rows.
 *
 * The items come out in the order `itemRows` is given, so the caller must read
 * them with {@link ORDER_ITEMS_IN_ORDER} — `findMany`'s own order is the
 * database's, not the customer's.
 *
 * @param orderRow - The order database row.
 * @param itemRows - The order item database rows, in line order.
 * @returns The assembled order.
 */
export function assembleOrder(orderRow: OrderRow, itemRows: OrderItemRow[]): Order {
  const items = itemRows.map(toOrderItem)

  const order: Order = {
    id: orderRow.id,
    userId: orderRow.userId,
    status: orderRow.status,
    items,
    subtotal: Number(orderRow.subtotal),
    tax: Number(orderRow.tax),
    shipping: Number(orderRow.shipping),
    discount: Number(orderRow.discount),
    total: Number(orderRow.total),
    createdAt: orderRow.createdAt,
    updatedAt: orderRow.updatedAt,
  }

  const shippingAddress = parseOrderObject<Address>(orderRow.shippingAddress)
  if (shippingAddress) order.shippingAddress = shippingAddress

  const billingAddress = parseOrderObject<Address>(orderRow.billingAddress)
  if (billingAddress) order.billingAddress = billingAddress

  if (orderRow.paymentId) order.paymentId = orderRow.paymentId
  if (orderRow.notes) order.notes = orderRow.notes

  return order
}

/**
 * Computes the subtotal from a list of order items (price × quantity).
 * @param items - The order items.
 * @returns The subtotal amount.
 */
export function computeSubtotal(items: { price: number; quantity: number }[]): number {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0)
}
