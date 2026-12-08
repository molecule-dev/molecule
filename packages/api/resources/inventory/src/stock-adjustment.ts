import { create, updateById } from '@molecule/api-database'

import { writeInventory } from './transactions.js'
import type { StockAdjustment, StockInfo, StockMovementRow, StockRow } from './types.js'
import { toStockInfo } from './utilities.js'

const MAX_STOCK = 2_147_483_647

/** A validation or availability error known before a stock adjustment commits. */
export class StockAdjustmentError extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly key: string,
    message: string,
  ) {
    super(message)
  }
}

/**
 * Check the stock adjustment body before it reaches the database.
 * @param input - A proposed adjustment.
 * @returns Whether its fields are valid.
 */
export function validAdjustment(
  input: StockAdjustment | null | undefined,
): input is StockAdjustment {
  return (
    !!input &&
    Number.isInteger(input.quantity) &&
    Math.abs(input.quantity) <= MAX_STOCK &&
    ['add', 'remove', 'set'].includes(input.type) &&
    (input.variantId == null || typeof input.variantId === 'string') &&
    (input.reason == null || typeof input.reason === 'string')
  )
}

/**
 * Adjust stock and record its movement in the same write.
 * @param productId - Product being updated.
 * @param input - Validated adjustment.
 * @returns Current stock after the write commits.
 */
export async function adjustStock(productId: string, input: StockAdjustment): Promise<StockInfo> {
  const variantId = input.variantId ?? null
  return writeInventory(async (locked) => {
    let row = await locked.stock(productId, variantId, true)
    const previous = row?.total ?? 0
    const count = input.quantity
    const total =
      input.type === 'add'
        ? previous + count
        : input.type === 'remove'
          ? row
            ? previous - count
            : 0
          : count
    if (total > MAX_STOCK) {
      throw new StockAdjustmentError(
        400,
        'inventory.error.invalidAdjustment',
        'Stock exceeds the supported quantity',
      )
    }
    if (row && total < row.reserved) {
      if (input.type === 'set') {
        throw new StockAdjustmentError(
          409,
          'inventory.error.insufficientStockSet',
          'Cannot set: value is below reserved quantity',
        )
      }
      throw new StockAdjustmentError(
        409,
        'inventory.error.insufficientStock',
        'Cannot remove: would drop below reserved quantity',
      )
    }
    if (row) {
      const result = await updateById<StockRow>('inventory_stock', row.id, { total })
      row = result.data ?? { ...row, total }
    } else {
      const result = await create<StockRow>('inventory_stock', {
        productId,
        variantId,
        total,
        reserved: 0,
        lowStockThreshold: 10,
      })
      row = result.data!
    }
    await create<StockMovementRow>('inventory_movements', {
      productId,
      variantId,
      type: 'adjustment',
      quantity: input.type === 'add' ? count : input.type === 'remove' ? -count : total,
      reason: input.reason ?? null,
      referenceId: null,
    })
    return toStockInfo(row)
  })
}
