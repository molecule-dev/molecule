import { create, deleteById, updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeResponse } from '@molecule/api-resource'

import {
  assertReservationActor,
  getInventorySession,
  isInventoryAdmin,
} from '../authorizers/index.js'
import { writeInventory } from '../transactions.js'
import type { StockMovementRow } from '../types.js'

/**
 * Consume or release a reservation once, together with its stock movement.
 * @param reservationId - Reservation being settled.
 * @param res - Authenticated request response.
 * @param confirm - When true, consume the reserved units.
 */
export async function settle(
  reservationId: string,
  res: MoleculeResponse,
  confirm: boolean,
): Promise<void> {
  const actor = getInventorySession(res)?.userId
  if (!actor) {
    assertReservationActor(res, null)
    return
  }
  const administrator = isInventoryAdmin(res)
  const operation = confirm ? 'confirm' : 'release'
  try {
    const result = await writeInventory(async (locked) => {
      const reservation = await locked.reservation(reservationId)
      if (!reservation) return { status: 404 } as const
      if (reservation.userId !== actor && !administrator) {
        return { status: 403, owner: reservation.userId } as const
      }
      const { productId, variantId, quantity } = reservation
      const stock = await locked.stock(productId, variantId)
      if (stock) {
        const reserved = Math.max(0, stock.reserved - quantity)
        await updateById(
          'inventory_stock',
          stock.id,
          confirm ? { reserved, total: Math.max(reserved, stock.total - quantity) } : { reserved },
        )
      }
      await create<StockMovementRow>('inventory_movements', {
        productId,
        variantId,
        type: confirm ? 'confirmation' : 'release',
        quantity: confirm ? -quantity : quantity,
        reason: null,
        referenceId: reservationId,
      })
      await deleteById('inventory_reservations', reservationId)
      return { status: 204 } as const
    })
    if (result.status === 404) {
      res.status(404).json({
        error: t('inventory.error.reservationNotFound', undefined, {
          defaultValue: 'Reservation not found',
        }),
        errorKey: 'inventory.error.reservationNotFound',
      })
      return
    }
    if (result.status === 403) {
      assertReservationActor(res, result.owner)
      return
    }
    logger.debug(confirm ? 'Reservation confirmed' : 'Reservation released', { reservationId })
    res.status(204).end()
  } catch (error) {
    logger.error(`Failed to ${operation} reservation`, { reservationId, error })
    const key = confirm ? 'inventory.error.confirmFailed' : 'inventory.error.releaseFailed'
    const options = { defaultValue: `Failed to ${operation} reservation` }
    res.status(500).json({
      error: confirm
        ? t('inventory.error.confirmFailed', undefined, options)
        : t('inventory.error.releaseFailed', undefined, options),
      errorKey: key,
    })
  }
}
