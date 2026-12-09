import { deleteById, findMany, updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { findCart, withCartOwner } from '../cart-store.js'
import type { CartItemRow } from '../types.js'

/**
 * Removes all items and the applied coupon from the user's cart.
 * @param _req - The request object (unused).
 * @param res - The response object.
 */
export async function clearCart(_req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('cart.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'cart.error.unauthorized',
    })
    return
  }

  try {
    const cartId = await withCartOwner(userId, async () => {
      const cart = await findCart(userId)
      if (!cart) return null
      const items = await findMany<CartItemRow>('cart_items', {
        where: [{ field: 'cartId', operator: '=', value: cart.id }],
      })
      for (const item of items) {
        await deleteById('cart_items', item.id)
      }
      await updateById('carts', cart.id, { coupon: null, updatedAt: new Date().toISOString() })
      return cart.id
    })
    if (cartId) logger.debug('Cart cleared', { userId, cartId })
    res.status(204).end()
  } catch (error) {
    logger.error('Failed to clear cart', { userId, error })
    res.status(500).json({
      error: t('cart.error.clearFailed', undefined, { defaultValue: 'Failed to clear cart' }),
      errorKey: 'cart.error.clearFailed',
    })
  }
}
