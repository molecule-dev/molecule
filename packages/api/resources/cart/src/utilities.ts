/**
 * Cart utility functions for computing totals and assembling cart objects.
 *
 * @module
 */

import { Decimal } from 'decimal.js'

import type { AppliedCoupon, Cart, CartItem, CartItemRow, CartRow } from './types.js'

/** Default tax rate (percentage). */
const TAX_RATE = 0
const Money = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP })

/** Restore persisted JSON whether the database returned text or an object. */
function storedObject(value: string | object | null): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch (_error) {
    // Malformed optional metadata or coupons cannot affect the cart totals.
  }
  return undefined
}

/** Total the stored decimal prices without introducing fractional pennies. */
function subtotalFor(items: CartItem[]): Decimal {
  return items.reduce(
    (sum, item) => sum.plus(new Money(item.price).times(item.quantity)),
    new Money(0),
  )
}

/** Apply the coupon in decimal and round percentage discounts to cents. */
function discountFor(coupon: AppliedCoupon | undefined, subtotal: Decimal): Decimal {
  const stored: unknown = coupon?.value
  if (!coupon || (typeof stored !== 'number' && typeof stored !== 'string')) return new Money(0)
  const value = Number(stored)
  if (!Number.isFinite(value) || value < 0) return new Money(0)
  const discount =
    coupon.type === 'percentage'
      ? subtotal.mul(value).div(100).toDecimalPlaces(2)
      : new Money(value)
  return Money.min(subtotal, discount)
}

/**
 * Converts a database cart-item row into a typed {@link CartItem}.
 * @param row - The raw database row.
 * @returns The deserialized cart item.
 */
export function toCartItem(row: CartItemRow): CartItem {
  const item: CartItem = {
    id: row.id,
    productId: row.productId,
    name: row.name,
    price: Number(row.price),
    quantity: row.quantity,
  }
  if (row.variantId) item.variantId = row.variantId
  if (row.image) item.image = row.image
  const metadata = storedObject(row.metadata)
  if (metadata) item.metadata = metadata
  return item
}

/**
 * Computes the subtotal from a list of cart items (price × quantity).
 * @param items - The cart items.
 * @returns The subtotal amount.
 */
export function computeSubtotal(items: CartItem[]): number {
  return subtotalFor(items).toNumber()
}

/**
 * Computes the discount from an applied coupon and a subtotal.
 * @param coupon - The applied coupon, if any.
 * @param subtotal - The cart subtotal.
 * @returns The discount amount (clamped to subtotal).
 */
export function computeDiscount(coupon: AppliedCoupon | undefined, subtotal: number): number {
  return discountFor(coupon, new Money(subtotal)).toNumber()
}

/**
 * Computes tax from the taxable amount.
 * @param taxableAmount - The amount to tax (subtotal − discount).
 * @returns The tax amount.
 */
export function computeTax(taxableAmount: number): number {
  return Math.round(taxableAmount * TAX_RATE) / 100
}

/**
 * Assembles a full {@link Cart} object from a database cart row and item rows.
 * @param cartRow - The cart database row.
 * @param itemRows - The cart item database rows.
 * @returns The assembled cart.
 */
export function assembleCart(cartRow: CartRow, itemRows: CartItemRow[]): Cart {
  const items = itemRows.map(toCartItem)
  const coupon = storedObject(cartRow.coupon) as AppliedCoupon | undefined
  const subtotal = subtotalFor(items)
  const discount = discountFor(coupon, subtotal)
  const taxable = subtotal.minus(discount)
  const tax = computeTax(taxable.toNumber())

  return {
    id: cartRow.id,
    userId: cartRow.userId,
    items,
    coupon,
    subtotal: subtotal.toNumber(),
    discount: discount.toNumber(),
    tax,
    total: taxable.plus(tax).toNumber(),
    updatedAt: cartRow.updatedAt,
  }
}
