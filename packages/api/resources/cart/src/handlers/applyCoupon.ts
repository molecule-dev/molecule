import { findOne } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { requireCart, updateCart, withCartOwner } from '../cart-store.js'
import type { ApplyCouponInput } from '../types.js'

/**
 * Applies a coupon code to the user's cart. The coupon is validated by looking
 * it up in the `coupons` table. Replaces any previously applied coupon.
 * @param req - The request with {@link ApplyCouponInput} body.
 * @param res - The response object.
 */
export async function applyCoupon(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('cart.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'cart.error.unauthorized',
    })
    return
  }

  const input = (req.body ?? {}) as Partial<ApplyCouponInput>
  if (typeof input.code !== 'string' || !input.code) {
    res.status(400).json({
      error: t('cart.error.couponCodeRequired', undefined, {
        defaultValue: 'Coupon code is required',
      }),
      errorKey: 'cart.error.couponCodeRequired',
    })
    return
  }

  try {
    const cart = await withCartOwner(userId, async () => {
      const coupon = await findOne<{
        code: string
        type: 'percentage' | 'fixed'
        value: number | string
      }>('coupons', [
        { field: 'code', operator: '=', value: input.code },
        { field: 'active', operator: '=', value: true },
      ])
      if (!coupon) return null
      return updateCart(await requireCart(userId), {
        coupon: JSON.stringify({
          code: coupon.code,
          type: coupon.type,
          value: Number(coupon.value),
        }),
      })
    })
    if (!cart) {
      res.status(404).json({
        error: t('cart.error.couponNotFound', undefined, {
          defaultValue: 'Coupon not found or inactive',
        }),
        errorKey: 'cart.error.couponNotFound',
      })
      return
    }

    logger.debug('Coupon applied', { userId })
    res.json(cart)
  } catch (error) {
    logger.error('Failed to apply coupon', { userId, error })
    res.status(500).json({
      error: t('cart.error.applyCouponFailed', undefined, {
        defaultValue: 'Failed to apply coupon',
      }),
      errorKey: 'cart.error.applyCouponFailed',
    })
  }
}
