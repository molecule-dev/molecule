import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { findCart, updateCart, withCartOwner } from '../cart-store.js'

/**
 * Removes the currently applied coupon from the user's cart.
 * @param _req - The request object (unused).
 * @param res - The response object.
 */
export async function removeCoupon(_req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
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
      return existing ? updateCart(existing, { coupon: null }) : null
    })
    if (!cart) {
      res.status(404).json({
        error: t('cart.error.notFound', undefined, { defaultValue: 'Cart not found' }),
        errorKey: 'cart.error.notFound',
      })
      return
    }

    logger.debug('Coupon removed', { userId, cartId: cart.id })
    res.json(cart)
  } catch (error) {
    logger.error('Failed to remove coupon', { userId, error })
    res.status(500).json({
      error: t('cart.error.removeCouponFailed', undefined, {
        defaultValue: 'Failed to remove coupon',
      }),
      errorKey: 'cart.error.removeCouponFailed',
    })
  }
}
