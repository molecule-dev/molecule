/**
 * Handler for bulk stock updates.
 *
 * @module
 */

import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { assertInventoryAdmin } from '../authorizers/index.js'
import { adjustStock, StockAdjustmentError, validAdjustment } from '../stock-adjustment.js'
import type { BulkStockAdjustment, BulkUpdateItemResult } from '../types.js'

/**
 * Processes multiple stock adjustments in a single request.
 * @param req - The request with `adjustments` array body.
 * @param res - The response object.
 */
export async function bulkUpdate(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  // Admin-only: bulk-rewriting stock is a catalog mutation. Fail closed
  // in-handler so the gate holds even if the route middleware is dropped.
  if (!assertInventoryAdmin(res)) {
    return
  }

  const { adjustments } = (req.body ?? {}) as { adjustments?: Array<BulkStockAdjustment | null> }

  if (!adjustments || !Array.isArray(adjustments) || adjustments.length === 0) {
    res.status(400).json({
      error: t('inventory.error.adjustmentsRequired', undefined, {
        defaultValue: 'At least one adjustment is required',
      }),
      errorKey: 'inventory.error.adjustmentsRequired',
    })
    return
  }

  try {
    const results: BulkUpdateItemResult[] = []
    for (const adjustment of adjustments) {
      const identity = {
        productId: adjustment?.productId ?? 'unknown',
        variantId: adjustment?.variantId,
      }
      try {
        if (
          !validAdjustment(adjustment) ||
          typeof adjustment.productId !== 'string' ||
          !adjustment.productId ||
          adjustment.quantity < 0
        ) {
          results.push({ ...identity, success: false, error: 'Invalid adjustment parameters' })
          continue
        }
        const stock = await adjustStock(adjustment.productId, adjustment)
        results.push({ ...identity, success: true, stock })
      } catch (error) {
        let message: string
        if (error instanceof StockAdjustmentError) {
          message =
            error.key === 'inventory.error.insufficientStock'
              ? 'Would drop below reserved quantity'
              : error.key === 'inventory.error.insufficientStockSet'
                ? 'Value is below reserved quantity'
                : 'Invalid adjustment parameters'
        } else {
          logger.warn('Failed to process stock adjustment', {
            error,
            productId: identity.productId,
          })
          message = 'Internal error processing adjustment'
        }
        results.push({ ...identity, success: false, error: message })
      }
    }
    const succeeded = results.filter((result) => result.success).length
    const failed = results.length - succeeded

    logger.debug('Bulk stock update completed', {
      total: adjustments.length,
      succeeded,
      failed,
    })

    res.json({
      total: adjustments.length,
      succeeded,
      failed,
      results,
    })
  } catch (error) {
    logger.error('Failed to process bulk stock update', { error })
    res.status(500).json({
      error: t('inventory.error.bulkUpdateFailed', undefined, {
        defaultValue: 'Failed to process bulk stock update',
      }),
      errorKey: 'inventory.error.bulkUpdateFailed',
    })
  }
}
