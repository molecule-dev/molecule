import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { findCart, readCart, withCartOwner } from '../cart-store.js'
import type { CartSummary } from '../types.js'

/**
 * Returns a lightweight summary of the user's cart (item count, totals).
 * @param _req - The request object (unused).
 * @param res - The response object.
 */
export async function getCartSummary(_req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('cart.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'cart.error.unauthorized',
    })
    return
  }

  try {
    const cart = await withCartOwner(userId, async () => {
      const existing = await findCart(userId)
      return existing ? readCart(existing) : null
    })
    if (!cart) {
      const summary: CartSummary = { itemCount: 0, uniqueItems: 0, subtotal: 0, total: 0 }
      res.json(summary)
      return
    }

    const summary: CartSummary = {
      itemCount: cart.items.reduce((sum, item) => sum + item.quantity, 0),
      uniqueItems: cart.items.length,
      subtotal: cart.subtotal,
      total: cart.total,
    }

    res.json(summary)
  } catch (error) {
    logger.error('Failed to get cart summary', { userId, error })
    res.status(500).json({
      error: t('cart.error.summaryFailed', undefined, {
        defaultValue: 'Failed to get cart summary',
      }),
      errorKey: 'cart.error.summaryFailed',
    })
  }
}
