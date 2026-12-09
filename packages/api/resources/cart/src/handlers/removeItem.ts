import { deleteById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { changeItem } from '../cart-store.js'

/**
 * Removes an item from the user's cart by item ID.
 * @param req - The request with `itemId` route parameter.
 * @param res - The response object.
 */
export async function removeItem(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('cart.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'cart.error.unauthorized',
    })
    return
  }

  const itemId = req.params.itemId as string

  try {
    const cart = await changeItem(userId, itemId, (id) => deleteById('cart_items', id))
    if (cart === 'cart-missing') {
      res.status(404).json({
        error: t('cart.error.notFound', undefined, { defaultValue: 'Cart not found' }),
        errorKey: 'cart.error.notFound',
      })
      return
    }

    if (cart === 'item-missing') {
      res.status(404).json({
        error: t('cart.error.itemNotFound', undefined, { defaultValue: 'Cart item not found' }),
        errorKey: 'cart.error.itemNotFound',
      })
      return
    }

    res.json(cart)
  } catch (error) {
    logger.error('Failed to remove cart item', { userId, itemId, error })
    res.status(500).json({
      error: t('cart.error.removeItemFailed', undefined, {
        defaultValue: 'Failed to remove item from cart',
      }),
      errorKey: 'cart.error.removeItemFailed',
    })
  }
}
