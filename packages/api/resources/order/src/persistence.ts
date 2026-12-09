import {
  create,
  getActiveTransaction,
  getPool,
  hasPool,
  updateById,
  updateMany,
  withTransaction,
} from '@molecule/api-database'

import type { OrderRow, OrderStatus } from './types.js'

/** Run compound order writes atomically when the bonded store supports transactions. */
export async function withOrderTransaction<T>(work: () => Promise<T>): Promise<T> {
  return hasPool() && getPool().transaction ? withTransaction(work) : work()
}

/** Update the order and append its history entry only if its status has stayed the same. */
export async function persistOrderStatus(
  order: OrderRow,
  status: OrderStatus,
  metadata?: Record<string, unknown>,
): Promise<OrderRow | null> {
  const previous = Date.parse(String(order.updatedAt))
  const now = new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0))
  const updatedAt = now.toISOString()
  return withOrderTransaction(async () => {
    const changes = { status, updatedAt }
    if (getActiveTransaction()) {
      const mutation = await updateMany(
        'orders',
        [
          { field: 'id', operator: '=', value: order.id },
          { field: 'status', operator: '=', value: order.status },
        ],
        changes,
      )
      if (mutation.affected === 0) return null
    } else {
      await updateById('orders', order.id, changes)
    }
    await create('order_events', {
      orderId: order.id,
      status,
      metadata: metadata ? JSON.stringify(metadata) : null,
      createdAt: updatedAt,
    })
    return { ...order, ...changes }
  })
}
