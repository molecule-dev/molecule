import { updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { changeItem } from '../cart-store.js'
import type { UpdateCartItemInput } from '../types.js'

/**
 * Updates the quantity of a specific item in the user's cart.
 * @param req - The request with `itemId` param and {@link UpdateCartItemInput} body.
 * @param res - The response object.
 */
export async function updateQuantity(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('cart.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'cart.error.unauthorized',
    })
    return
  }

  const itemId = req.params.itemId as string
  const input = (req.body ?? {}) as UpdateCartItemInput

  if (
    input.quantity == null ||
    typeof input.quantity !== 'number' ||
    !Number.isInteger(input.quantity) ||
    input.quantity < 1 ||
    input.quantity > 2_147_483_647
  ) {
    res.status(400).json({
      error: t('cart.error.invalidQuantity', undefined, {
        defaultValue: 'Quantity must be an integer of at least 1',
      }),
      errorKey: 'cart.error.invalidQuantity',
    })
    return
  }

  try {
    const cart = await changeItem(userId, itemId, (id) =>
      updateById('cart_items', id, { quantity: input.quantity }),
    )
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
    logger.error('Failed to update cart item quantity', { userId, itemId, error })
    res.status(500).json({
      error: t('cart.error.updateFailed', undefined, {
        defaultValue: 'Failed to update cart item',
      }),
      errorKey: 'cart.error.updateFailed',
    })
  }
}
