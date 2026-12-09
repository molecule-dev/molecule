import { Decimal } from 'decimal.js'

import { create as dbCreate, findOne, updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { requireCart, updateCart, withCartOwner } from '../cart-store.js'
import type { AddCartItemInput, CartItemRow } from '../types.js'

/**
 * Adds an item to the authenticated user's cart. If the same product+variant already
 * exists, increments the quantity instead of creating a duplicate entry.
 *
 * ⚠️ CLIENT-PRICE TRUST BOUNDARY ⚠️ — the unit `price` comes from
 * the request body. This resource has no product catalog, so it
 * CANNOT verify the price; the validation below only rejects malformed money
 * (negative price, non-integer/zero quantity). NEVER charge a customer off a
 * cart-item `price`: at checkout, re-resolve every unit price SERVER-SIDE from
 * the product/menu table (keyed by `productId`/`variantId`) and recompute
 * totals from those trusted values, ignoring the client-supplied `price`.
 *
 * @param req - The request with {@link AddCartItemInput} body.
 * @param res - The response object.
 */
export async function addItem(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('cart.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'cart.error.unauthorized',
    })
    return
  }

  const input = (req.body ?? {}) as AddCartItemInput

  if (
    typeof input.productId !== 'string' ||
    !input.productId ||
    typeof input.name !== 'string' ||
    !input.name ||
    input.price == null ||
    input.quantity == null ||
    (input.variantId != null && typeof input.variantId !== 'string') ||
    (input.image != null && typeof input.image !== 'string') ||
    (input.metadata != null &&
      (typeof input.metadata !== 'object' || Array.isArray(input.metadata)))
  ) {
    res.status(400).json({
      error: t('cart.error.itemRequired', undefined, {
        defaultValue: 'productId, name, price, and quantity are required',
      }),
      errorKey: 'cart.error.itemRequired',
    })
    return
  }

  // Reject a negative/non-finite unit price (malformed money). This does NOT
  // verify the price is CORRECT — see the trust-boundary note above.
  if (
    typeof input.price !== 'number' ||
    !Number.isFinite(input.price) ||
    input.price < 0 ||
    input.price > 99_999_999.99
  ) {
    res.status(400).json({
      error: t('cart.error.invalidPrice', undefined, {
        defaultValue: 'Price must be a non-negative number',
      }),
      errorKey: 'cart.error.invalidPrice',
    })
    return
  }

  if (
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
    const result = await withCartOwner(userId, async () => {
      const cart = await requireCart(userId)
      const variant = input.variantId || null
      const existing = await findOne<CartItemRow>('cart_items', [
        { field: 'cartId', operator: '=', value: cart.id },
        { field: 'productId', operator: '=', value: input.productId },
        { field: 'variantId', operator: variant === null ? 'is_null' : '=', value: variant },
      ])
      if (existing) {
        const quantity = existing.quantity + input.quantity
        if (quantity > 2_147_483_647) return null
        await updateById('cart_items', existing.id, { quantity })
      } else {
        const price = new Decimal(input.price).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
        await dbCreate('cart_items', {
          cartId: cart.id,
          productId: input.productId,
          variantId: variant,
          name: input.name,
          price,
          quantity: input.quantity,
          image: input.image ?? null,
          metadata: input.metadata ? JSON.stringify(input.metadata) : null,
        })
      }
      return updateCart(cart)
    })
    if (!result) {
      res.status(400).json({
        error: t('cart.error.invalidQuantity', undefined, {
          defaultValue: 'Quantity must be an integer of at least 1',
        }),
        errorKey: 'cart.error.invalidQuantity',
      })
      return
    }
    res.status(201).json(result)
  } catch (error) {
    logger.error('Failed to add item to cart', { userId, error })
    res.status(500).json({
      error: t('cart.error.addItemFailed', undefined, {
        defaultValue: 'Failed to add item to cart',
      }),
      errorKey: 'cart.error.addItemFailed',
    })
  }
}
