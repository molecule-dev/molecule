/**
 * Handler for retrieving stock information for a product.
 *
 * @module
 */

import { findOne } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { getInventorySession } from '../authorizers/index.js'
import { stockWhere } from '../transactions.js'
import type { StockRow } from '../types.js'
import { toStockInfo } from '../utilities.js'

/**
 * Returns stock information for the given product (and optional variant).
 * @param req - The request with `productId` param and optional `variantId` query.
 * @param res - The response object.
 */
export async function getStock(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  // Stock levels are business data — require auth in the handler. Fail closed.
  if (!getInventorySession(res)?.userId) {
    res.status(401).json({
      error: t('resource.error.unauthorized', undefined, { defaultValue: 'Unauthorized.' }),
      errorKey: 'resource.error.unauthorized',
    })
    return
  }
  const { productId } = req.params
  const variantId = req.query.variantId as string | undefined

  try {
    const row = await findOne<StockRow>('inventory_stock', stockWhere(productId, variantId ?? null))

    if (!row) {
      res.status(404).json({
        error: t('inventory.error.stockNotFound', undefined, {
          defaultValue: 'Stock record not found',
        }),
        errorKey: 'inventory.error.stockNotFound',
      })
      return
    }

    res.json(toStockInfo(row))
  } catch (error) {
    logger.error('Failed to get stock', { productId, variantId, error })
    res.status(500).json({
      error: t('inventory.error.getStockFailed', undefined, {
        defaultValue: 'Failed to get stock information',
      }),
      errorKey: 'inventory.error.getStockFailed',
    })
  }
}
