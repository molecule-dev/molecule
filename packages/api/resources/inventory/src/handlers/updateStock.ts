/**
 * Handler for updating stock levels for a product.
 *
 * @module
 */

import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { assertInventoryAdmin } from '../authorizers/index.js'
import { adjustStock, StockAdjustmentError, validAdjustment } from '../stock-adjustment.js'
import type { StockAdjustment } from '../types.js'

/**
 * Updates stock for the given product. Creates the stock record if it doesn't exist.
 * @param req - The request with `productId` param and {@link StockAdjustment} body.
 * @param res - The response object.
 */
export async function updateStock(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  // Admin-only: rewriting stock is a catalog mutation. Fail closed in-handler so
  // the gate holds even if the route middleware is dropped by the injector.
  if (!assertInventoryAdmin(res)) {
    return
  }

  const { productId } = req.params
  const input = req.body as StockAdjustment

  if (!validAdjustment(input)) {
    res.status(400).json({
      error: t('inventory.error.invalidAdjustment', undefined, {
        defaultValue: 'Invalid adjustment: quantity and valid type (add, remove, set) are required',
      }),
      errorKey: 'inventory.error.invalidAdjustment',
    })
    return
  }

  if (input.quantity < 0) {
    res.status(400).json({
      error: t('inventory.error.negativeQuantity', undefined, {
        defaultValue: 'Quantity must be non-negative',
      }),
      errorKey: 'inventory.error.negativeQuantity',
    })
    return
  }

  try {
    const stock = await adjustStock(productId, input)
    logger.debug('Stock updated', {
      productId,
      variantId: input.variantId ?? null,
      type: input.type,
      quantity: input.quantity,
    })
    res.json(stock)
  } catch (error) {
    if (error instanceof StockAdjustmentError) {
      const options = { defaultValue: error.message }
      const message =
        error.key === 'inventory.error.insufficientStock'
          ? t('inventory.error.insufficientStock', undefined, options)
          : error.key === 'inventory.error.insufficientStockSet'
            ? t('inventory.error.insufficientStockSet', undefined, options)
            : t('inventory.error.invalidAdjustment', undefined, options)
      res.status(error.status).json({
        error: message,
        errorKey: error.key,
      })
      return
    }
    logger.error('Failed to update stock', { productId, error })
    res.status(500).json({
      error: t('inventory.error.updateFailed', undefined, {
        defaultValue: 'Failed to update stock',
      }),
      errorKey: 'inventory.error.updateFailed',
    })
  }
}
