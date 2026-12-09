/**
 * Handler for reserving stock for an order.
 *
 * @module
 */

import { create, updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { getInventorySession } from '../authorizers/index.js'
import { writeInventory } from '../transactions.js'
import type { ReservationRow, ReserveStockInput, StockMovementRow } from '../types.js'
import { toReservation } from '../utilities.js'

/**
 * Reserves stock for the given product and order.
 * @param req - The request with `productId` param and {@link ReserveStockInput} body.
 * @param res - The response object.
 */
export async function reserve(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  // A reservation is tied to the caller's cart/order — require an authenticated
  // user and bind the reservation to them so release/confirm can verify
  // ownership. Fail closed in-handler regardless of route middleware.
  const userId = getInventorySession(res)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('resource.error.unauthorized', undefined, { defaultValue: 'Unauthorized.' }),
      errorKey: 'resource.error.unauthorized',
    })
    return
  }

  const { productId } = req.params
  const input = (req.body ?? {}) as ReserveStockInput
  const variantId = (req.query.variantId as string | undefined) ?? null

  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 2_147_483_647) {
    res.status(400).json({
      error: t('inventory.error.invalidQuantity', undefined, {
        defaultValue: 'Quantity must be at least 1',
      }),
      errorKey: 'inventory.error.invalidQuantity',
    })
    return
  }

  if (typeof input.orderId !== 'string' || !input.orderId) {
    res.status(400).json({
      error: t('inventory.error.orderIdRequired', undefined, {
        defaultValue: 'Order ID is required',
      }),
      errorKey: 'inventory.error.orderIdRequired',
    })
    return
  }

  try {
    const result = await writeInventory(async (locked) => {
      const row = await locked.stock(productId, variantId)
      if (!row) {
        return {
          status: 404,
          key: 'inventory.error.stockNotFound',
          message: 'Stock record not found',
        } as const
      }
      if (input.quantity > row.total - row.reserved) {
        return {
          status: 409,
          key: 'inventory.error.insufficientAvailable',
          message: 'Insufficient stock available',
        } as const
      }
      const reservation = await create<ReservationRow>('inventory_reservations', {
        productId,
        variantId,
        quantity: input.quantity,
        orderId: input.orderId,
        userId,
      })
      await updateById('inventory_stock', row.id, {
        reserved: row.reserved + input.quantity,
      })
      await create<StockMovementRow>('inventory_movements', {
        productId,
        variantId,
        type: 'reservation',
        quantity: -input.quantity,
        reason: null,
        referenceId: input.orderId,
      })
      return { status: 201, data: reservation.data! } as const
    })
    if (result.status !== 201) {
      const options = { defaultValue: result.message }
      res.status(result.status).json({
        error:
          result.status === 404
            ? t('inventory.error.stockNotFound', undefined, options)
            : t('inventory.error.insufficientAvailable', undefined, options),
        errorKey: result.key,
      })
      return
    }

    logger.debug('Stock reserved', {
      productId,
      variantId,
      quantity: input.quantity,
      orderId: input.orderId,
    })

    res.status(201).json(toReservation(result.data))
  } catch (error) {
    logger.error('Failed to reserve stock', { productId, error })
    res.status(500).json({
      error: t('inventory.error.reserveFailed', undefined, {
        defaultValue: 'Failed to reserve stock',
      }),
      errorKey: 'inventory.error.reserveFailed',
    })
  }
}
