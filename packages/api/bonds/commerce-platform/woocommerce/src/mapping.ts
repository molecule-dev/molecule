/**
 * Maps WooCommerce REST v3 records onto the `@molecule/api-commerce-platform`
 * types, checking every field the core type requires. A body that does not
 * match the documented shape throws instead of yielding a half-filled record.
 *
 * @module
 */

import type {
  CommerceCustomer,
  CommerceMoney,
  CommerceOrder,
  CommerceOrderLineItem,
  CommerceProduct,
  CommerceProductStatus,
  CommerceVariant,
} from '@molecule/api-commerce-platform'

import { CURRENCY_CODE } from './currency.js'
import { DECIMAL_FORMAT, divideSum } from './decimal.js'
import { invalidResponse, isRecord } from './errors.js'
import { decodeEntities, htmlToText } from './text.js'

/** A WordPress GMT timestamp without an offset (`2026-12-17T15:00:00`). */
const GMT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/

/** A timestamp that already names its offset. */
const ZONED_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/**
 * Reads a required object.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The object.
 */
export const requireRecord = (
  operation: string,
  value: unknown,
  where: string,
): Record<string, unknown> => {
  if (!isRecord(value)) throw invalidResponse(operation, `${where} is not an object`)
  return value
}

/**
 * Reads a required list.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The list.
 */
export const requireList = (operation: string, value: unknown, where: string): unknown[] => {
  if (!Array.isArray(value)) throw invalidResponse(operation, `${where} is not a list`)
  return value
}

/**
 * Reads an optional list; `null` and absent read as empty.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The list.
 */
const optionalList = (operation: string, value: unknown, where: string): unknown[] =>
  value === undefined || value === null ? [] : requireList(operation, value, where)

/**
 * Reads a record id (WooCommerce ids are positive integers).
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The id as a string.
 */
const requireId = (operation: string, value: unknown, where: string): string => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value)) return value
  throw invalidResponse(operation, `${where} is not a record id`)
}

/**
 * Reads a string that may be empty (a draft's name or slug); `null` and
 * absent read as empty.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The string.
 */
const stringOrEmpty = (operation: string, value: unknown, where: string): string => {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw invalidResponse(operation, `${where} is not a string`)
  return value
}

/**
 * Reads an optional string; `null`, absent and empty (after trimming) all read as absent.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The string, or `undefined`.
 */
const optionalString = (operation: string, value: unknown, where: string): string | undefined =>
  stringOrEmpty(operation, value, where).trim() || undefined

/**
 * Reads an optional decimal amount; `null`, absent and `''` (no price set)
 * read as absent.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The amount as a decimal string, or `undefined`.
 */
const optionalAmount = (operation: string, value: unknown, where: string): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'string' && DECIMAL_FORMAT.test(value.trim())) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  throw invalidResponse(operation, `${where} is not a decimal amount`)
}

/**
 * Reads a required decimal amount.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The amount as a decimal string.
 */
const requireAmount = (operation: string, value: unknown, where: string): string => {
  const amount = optionalAmount(operation, value, where)
  if (amount === undefined) throw invalidResponse(operation, `${where} is not a decimal amount`)
  return amount
}

/**
 * Reads a whole number.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The number.
 */
const requireInteger = (operation: string, value: unknown, where: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw invalidResponse(operation, `${where} is not a whole number`)
  }
  return value
}

/**
 * Reads an optional WordPress GMT timestamp as ISO 8601.
 * @param operation - The provider operation, for the error.
 * @param value - The `*_gmt` value (`2026-12-17T15:00:00`, no offset).
 * @param where - Its path, for the error.
 * @returns The ISO 8601 timestamp in UTC, or `undefined` when absent or unreadable.
 */
const gmtTimestamp = (operation: string, value: unknown, where: string): string | undefined => {
  const text = optionalString(operation, value, where)
  if (text === undefined) return undefined
  if (GMT_TIMESTAMP.test(text)) return `${text}Z`
  return ZONED_TIMESTAMP.test(text) ? text : undefined
}

/**
 * Reads a stock quantity when WooCommerce tracks stock for the item.
 * @param operation - The provider operation, for the error.
 * @param record - The product or variation.
 * @param where - Its path, for the error.
 * @returns The quantity, or `undefined` when stock is not tracked.
 */
const inventoryOf = (
  operation: string,
  record: Record<string, unknown>,
  where: string,
): number | undefined => {
  const managed = record.manage_stock === true || record.manage_stock === 'parent'
  if (!managed || record.stock_quantity === null || record.stock_quantity === undefined) {
    return undefined
  }
  return requireInteger(operation, record.stock_quantity, `${where}.stock_quantity`)
}

/**
 * Maps WooCommerce's product status and catalog visibility to the core status.
 * Only a published product visible in the shop is `'active'` (a published
 * product hidden from the catalog is reachable by link only, like an
 * unlisted one); a trashed product is `'archived'`; everything else (draft,
 * pending review, private, scheduled) is `'draft'`.
 * @param status - WooCommerce's `status`.
 * @param visibility - WooCommerce's `catalog_visibility`.
 * @returns The core status.
 */
export const productStatus = (status: unknown, visibility: unknown): CommerceProductStatus => {
  if (status === 'publish' && visibility !== 'hidden') return 'active'
  return status === 'trash' ? 'archived' : 'draft'
}

/**
 * Whether a product's sellable variants live in `/products/{id}/variations`
 * (a variable product, or any type with variation ids).
 * @param operation - The provider operation, for the error.
 * @param node - The product record.
 * @param where - Its path, for the error.
 * @returns `true` when the variations must be read.
 */
export const hasVariations = (operation: string, node: unknown, where: string): boolean =>
  optionalList(operation, requireRecord(operation, node, where).variations, `${where}.variations`)
    .length > 0

/**
 * Maps a variation. A variation that is not enabled (`status` other than
 * `publish`) or has no price set cannot be bought, so it is left out.
 * @param operation - The provider operation, for errors.
 * @param node - The variation record.
 * @param productTitle - The parent product's title (the fallback variant title).
 * @param currencyCode - The store's currency.
 * @param where - Its path, for errors.
 * @returns The variant, or `undefined` when it cannot be bought.
 */
export const mapVariation = (
  operation: string,
  node: unknown,
  productTitle: string,
  currencyCode: string,
  where: string,
): CommerceVariant | undefined => {
  const record = requireRecord(operation, node, where)
  const id = requireId(operation, record.id, `${where}.id`)
  if (record.status !== undefined && record.status !== 'publish') return undefined
  const amount = optionalAmount(operation, record.price, `${where}.price`)
  if (amount === undefined) return undefined

  const options = optionalList(operation, record.attributes, `${where}.attributes`).flatMap(
    (attribute, index) => {
      const option = optionalString(
        operation,
        requireRecord(operation, attribute, `${where}.attributes[${index}]`).option,
        `${where}.attributes[${index}].option`,
      )
      return option ? [decodeEntities(option)] : []
    },
  )
  const name = optionalString(operation, record.name, `${where}.name`)
  const sku = optionalString(operation, record.sku, `${where}.sku`)
  const inventoryQuantity = inventoryOf(operation, record, where)
  return {
    id,
    title: options.length > 0 ? options.join(' / ') : name ? decodeEntities(name) : productTitle,
    ...(sku ? { sku } : {}),
    price: { amount, currencyCode },
    ...(inventoryQuantity !== undefined ? { inventoryQuantity } : {}),
  }
}

/**
 * Maps a product. Its variants are, in order of precedence: the mapped
 * `variations` (a variable product), none for a grouped product (its
 * children are separate products), or one variant made of the product
 * itself (id, sku, price and stock of a simple or external product). A
 * variant with no price set is left out: it cannot be bought.
 * @param operation - The provider operation, for errors.
 * @param node - The product record.
 * @param currencyCode - The store's currency.
 * @param variations - The variation records read from `/products/{id}/variations`, for a product that has them.
 * @param where - Its path, for errors.
 * @returns The product.
 */
export const mapProduct = (
  operation: string,
  node: unknown,
  currencyCode: string,
  variations: unknown[] | undefined,
  where: string,
): CommerceProduct => {
  const record = requireRecord(operation, node, where)
  const id = requireId(operation, record.id, `${where}.id`)
  const title = decodeEntities(stringOrEmpty(operation, record.name, `${where}.name`))
  const description =
    htmlToText(stringOrEmpty(operation, record.description, `${where}.description`)) ||
    htmlToText(stringOrEmpty(operation, record.short_description, `${where}.short_description`))

  let variants: CommerceVariant[]
  if (variations !== undefined) {
    variants = variations.flatMap((variation, index) => {
      const variant = mapVariation(
        operation,
        variation,
        title,
        currencyCode,
        `${where}.variations[${index}]`,
      )
      return variant ? [variant] : []
    })
  } else if (record.type === 'grouped') {
    variants = []
  } else {
    const amount = optionalAmount(operation, record.price, `${where}.price`)
    const sku = optionalString(operation, record.sku, `${where}.sku`)
    const inventoryQuantity = inventoryOf(operation, record, where)
    variants =
      amount === undefined
        ? []
        : [
            {
              id,
              title,
              ...(sku ? { sku } : {}),
              price: { amount, currencyCode },
              ...(inventoryQuantity !== undefined ? { inventoryQuantity } : {}),
            },
          ]
  }

  const images = optionalList(operation, record.images, `${where}.images`).flatMap(
    (image, index) => {
      const src = optionalString(
        operation,
        requireRecord(operation, image, `${where}.images[${index}]`).src,
        `${where}.images[${index}].src`,
      )
      return src ? [src] : []
    },
  )
  const tags = optionalList(operation, record.tags, `${where}.tags`).flatMap((tag, index) => {
    const name = optionalString(
      operation,
      requireRecord(operation, tag, `${where}.tags[${index}]`).name,
      `${where}.tags[${index}].name`,
    )
    return name ? [decodeEntities(name)] : []
  })
  const updatedAt = gmtTimestamp(operation, record.date_modified_gmt, `${where}.date_modified_gmt`)

  return {
    id,
    handle: stringOrEmpty(operation, record.slug, `${where}.slug`),
    title,
    ...(description ? { description } : {}),
    status: productStatus(record.status, record.catalog_visibility),
    variants,
    images,
    tags,
    ...(updatedAt ? { updatedAt } : {}),
  }
}

/**
 * Maps an order's WooCommerce status to the core payment and fulfillment
 * states. WooCommerce has one status for both and no fulfillment tracking of
 * its own: `completed` reads as fulfilled, the statuses before it as
 * unfulfilled, and the rest (cancelled, refunded, failed, a plugin's own
 * status) report no fulfillment state.
 * @param status - WooCommerce's `status` (e.g. `'processing'`).
 * @param refunded - Whether the order has refunds.
 * @param paid - Whether WooCommerce recorded a payment date.
 * @returns The core `financialStatus` and `fulfillmentStatus`.
 */
export const orderStatuses = (
  status: string,
  refunded: boolean,
  paid: boolean,
): { financialStatus: string; fulfillmentStatus: string | undefined } => {
  const paidStatus = refunded ? 'partially_refunded' : 'paid'
  switch (status) {
    case 'pending':
    case 'on-hold':
    case 'checkout-draft':
      return { financialStatus: 'pending', fulfillmentStatus: 'unfulfilled' }
    case 'processing':
      return { financialStatus: paidStatus, fulfillmentStatus: 'unfulfilled' }
    case 'completed':
      return { financialStatus: paidStatus, fulfillmentStatus: 'fulfilled' }
    case 'refunded':
      return { financialStatus: 'refunded', fulfillmentStatus: undefined }
    case 'cancelled':
      return { financialStatus: 'voided', fulfillmentStatus: undefined }
    case 'failed':
      return { financialStatus: 'failed', fulfillmentStatus: undefined }
    default:
      return { financialStatus: paid ? paidStatus : 'pending', fulfillmentStatus: undefined }
  }
}

/**
 * Maps a line item. Its `price` is the unit price before discounts:
 * `subtotal / quantity`, plus the subtotal tax when the store's prices
 * include tax (so it matches the catalog price), exact when the quantity
 * divides evenly and otherwise rounded half away from zero to the cent.
 * @param operation - The provider operation, for errors.
 * @param node - The `line_items` entry.
 * @param currencyCode - The order's currency.
 * @param pricesIncludeTax - The order's `prices_include_tax`.
 * @param where - Its path, for errors.
 * @returns The line item.
 */
const mapLineItem = (
  operation: string,
  node: unknown,
  currencyCode: string,
  pricesIncludeTax: boolean,
  where: string,
): CommerceOrderLineItem => {
  const record = requireRecord(operation, node, where)
  const quantity = requireInteger(operation, record.quantity, `${where}.quantity`)
  const subtotal = requireAmount(operation, record.subtotal, `${where}.subtotal`)
  const subtotalTax = optionalAmount(operation, record.subtotal_tax, `${where}.subtotal_tax`)
  const parts = pricesIncludeTax && subtotalTax !== undefined ? [subtotal, subtotalTax] : [subtotal]
  const sku = optionalString(operation, record.sku, `${where}.sku`)
  return {
    id: requireId(operation, record.id, `${where}.id`),
    title: decodeEntities(stringOrEmpty(operation, record.name, `${where}.name`)),
    quantity,
    ...(sku ? { sku } : {}),
    price: { amount: divideSum(parts, Math.max(1, quantity)), currencyCode },
  }
}

/**
 * Maps an order.
 * @param operation - The provider operation, for errors.
 * @param node - The order record.
 * @param where - Its path, for errors.
 * @returns The order.
 */
export const mapOrder = (operation: string, node: unknown, where: string): CommerceOrder => {
  const record = requireRecord(operation, node, where)
  const id = requireId(operation, record.id, `${where}.id`)
  const currencyCode = record.currency
  if (typeof currencyCode !== 'string' || !CURRENCY_CODE.test(currencyCode)) {
    throw invalidResponse(operation, `${where}.currency is not an ISO 4217 code`)
  }
  const totalPrice: CommerceMoney = {
    amount: requireAmount(operation, record.total, `${where}.total`),
    currencyCode,
  }
  const number =
    typeof record.number === 'number'
      ? String(record.number)
      : optionalString(operation, record.number, `${where}.number`)
  const status = optionalString(operation, record.status, `${where}.status`)
  if (status === undefined) throw invalidResponse(operation, `${where}.status is not a string`)
  const refunded = optionalList(operation, record.refunds, `${where}.refunds`).length > 0
  const paid = gmtTimestamp(operation, record.date_paid_gmt, `${where}.date_paid_gmt`) !== undefined
  const { financialStatus, fulfillmentStatus } = orderStatuses(status, refunded, paid)
  const billing =
    record.billing === undefined || record.billing === null
      ? {}
      : requireRecord(operation, record.billing, `${where}.billing`)
  const email = optionalString(operation, billing.email, `${where}.billing.email`)
  const pricesIncludeTax = record.prices_include_tax === true
  const createdAt = gmtTimestamp(operation, record.date_created_gmt, `${where}.date_created_gmt`)

  return {
    id,
    name: `#${number ?? id}`,
    ...(email ? { email } : {}),
    financialStatus,
    ...(fulfillmentStatus ? { fulfillmentStatus } : {}),
    totalPrice,
    lineItems: requireList(operation, record.line_items, `${where}.line_items`).map((item, index) =>
      mapLineItem(operation, item, currencyCode, pricesIncludeTax, `${where}.line_items[${index}]`),
    ),
    ...(createdAt ? { createdAt } : {}),
  }
}

/**
 * Maps a customer. Email and names fall back to the billing address when the
 * account's own are empty; the phone number is the billing phone (WooCommerce
 * accounts have no other).
 * @param operation - The provider operation, for errors.
 * @param node - The customer record.
 * @param where - Its path, for errors.
 * @returns The customer.
 */
export const mapCustomer = (operation: string, node: unknown, where: string): CommerceCustomer => {
  const record = requireRecord(operation, node, where)
  const billing =
    record.billing === undefined || record.billing === null
      ? {}
      : requireRecord(operation, record.billing, `${where}.billing`)
  const field = (key: string): string | undefined =>
    optionalString(operation, record[key], `${where}.${key}`) ??
    optionalString(operation, billing[key], `${where}.billing.${key}`)
  const email = field('email')
  const firstName = field('first_name')
  const lastName = field('last_name')
  const phone = optionalString(operation, billing.phone, `${where}.billing.phone`)
  return {
    id: requireId(operation, record.id, `${where}.id`),
    ...(email ? { email } : {}),
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
    ...(phone ? { phone } : {}),
  }
}
