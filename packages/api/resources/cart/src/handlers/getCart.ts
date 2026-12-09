import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { readCart, requireCart, withCartOwner } from '../cart-store.js'

/**
 * Returns the authenticated user's cart. Creates an empty cart if none exists.
 * @param _req - The request object (unused — cart is identified by session user).
 * @param res - The response object.
 */
export async function getCart(_req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('cart.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'cart.error.unauthorized',
    })
    return
  }

  try {
    const cart = await withCartOwner(userId, async () => readCart(await requireCart(userId)))
    res.json(cart)
  } catch (error) {
    logger.error('Failed to get cart', { userId, error })
    res.status(500).json({
      error: t('cart.error.getFailed', undefined, { defaultValue: 'Failed to get cart' }),
      errorKey: 'cart.error.getFailed',
    })
  }
}
