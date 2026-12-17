/**
 * Maps Shopify GraphQL nodes onto the `@molecule/api-commerce-platform`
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

import { invalidResponse, isRecord } from './errors.js'

/** A connection's page: its nodes and where the next page starts. */
export interface ShopifyPage {
  /** The nodes on the page. */
  nodes: unknown[]
  /** The cursor of the next page; `undefined` on the last page. */
  nextCursor: string | undefined
}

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
 * Reads an optional object; `null` and absent read as absent.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The object, or `undefined`.
 */
const optionalRecord = (
  operation: string,
  value: unknown,
  where: string,
): Record<string, unknown> | undefined =>
  value === undefined || value === null ? undefined : requireRecord(operation, value, where)

/**
 * Reads a required non-empty string.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The string.
 */
const requireString = (operation: string, value: unknown, where: string): string => {
  if (typeof value !== 'string' || value === '') {
    throw invalidResponse(operation, `${where} is not a non-empty string`)
  }
  return value
}

/**
 * Reads an optional string; `null`, absent and empty all read as absent.
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The string, or `undefined`.
 */
const optionalString = (operation: string, value: unknown, where: string): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw invalidResponse(operation, `${where} is not a string`)
  return value
}

/**
 * Reads a list of strings (Shopify tags).
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The strings (empty for `null` / absent).
 */
const stringList = (operation: string, value: unknown, where: string): string[] => {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw invalidResponse(operation, `${where} is not a list of strings`)
  }
  return [...(value as string[])]
}

/**
 * Reads a decimal amount (Shopify's `Money`/`Decimal` scalars are strings).
 * @param operation - The provider operation, for the error.
 * @param value - The value.
 * @param where - Its path, for the error.
 * @returns The amount as a decimal string.
 */
const requireAmount = (operation: string, value: unknown, where: string): string => {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  throw invalidResponse(operation, `${where} is not a decimal amount`)
}

/**
 * Reads a `MoneyBag`'s shop-currency amount.
 * @param operation - The provider operation, for the error.
 * @param value - The `MoneyBag`.
 * @param where - Its path, for the error.
 * @returns The money in the shop's currency.
 */
const shopMoney = (operation: string, value: unknown, where: string): CommerceMoney => {
  const money = requireRecord(
    operation,
    requireRecord(operation, value, where).shopMoney,
    `${where}.shopMoney`,
  )
  return {
    amount: requireAmount(operation, money.amount, `${where}.shopMoney.amount`),
    currencyCode: requireString(operation, money.currencyCode, `${where}.shopMoney.currencyCode`),
  }
}

/**
 * Reads a connection: its nodes and the next page's cursor.
 * @param operation - The provider operation, for the error.
 * @param value - The connection.
 * @param where - Its path, for the error.
 * @returns The page.
 */
export const readPage = (operation: string, value: unknown, where: string): ShopifyPage => {
  const connection = requireRecord(operation, value, where)
  if (!Array.isArray(connection.nodes)) {
    throw invalidResponse(operation, `${where}.nodes is not a list`)
  }
  const pageInfo = requireRecord(operation, connection.pageInfo, `${where}.pageInfo`)
  if (typeof pageInfo.hasNextPage !== 'boolean') {
    throw invalidResponse(operation, `${where}.pageInfo.hasNextPage is not a boolean`)
  }
  return {
    nodes: connection.nodes,
    nextCursor: pageInfo.hasNextPage
      ? requireString(operation, pageInfo.endCursor, `${where}.pageInfo.endCursor`)
      : undefined,
  }
}

/**
 * Reads the shop's currency (the currency of every variant price).
 * @param operation - The provider operation, for the error.
 * @param data - The response's `data`.
 * @returns The ISO 4217 code.
 */
export const shopCurrency = (operation: string, data: Record<string, unknown>): string =>
  requireString(
    operation,
    requireRecord(operation, data.shop, 'shop').currencyCode,
    'shop.currencyCode',
  )

/**
 * Maps a Shopify product status. Only `ACTIVE` reads as `'active'` and
 * `ARCHIVED` as `'archived'`; `DRAFT`, `UNLISTED` and any status a newer API
 * version adds read as `'draft'`, so nothing reads as publicly listed unless
 * Shopify says it is.
 * @param status - Shopify's status.
 * @returns The core status.
 */
export const mapProductStatus = (status: string): CommerceProductStatus => {
  const value = status.toUpperCase()
  if (value === 'ACTIVE') return 'active'
  if (value === 'ARCHIVED') return 'archived'
  return 'draft'
}

/**
 * Maps a Shopify enum (`PARTIALLY_REFUNDED`) to the core's lower-case word.
 * @param operation - The provider operation, for the error.
 * @param value - The enum value.
 * @param where - Its path, for the error.
 * @returns The lower-case value, or `undefined` when absent.
 */
const lowerEnum = (operation: string, value: unknown, where: string): string | undefined =>
  optionalString(operation, value, where)?.toLowerCase()

/**
 * Maps a product variant.
 * @param operation - The provider operation, for the error.
 * @param node - The `ProductVariant` node.
 * @param currencyCode - The shop's currency.
 * @param where - Its path, for the error.
 * @returns The variant.
 */
export const mapVariant = (
  operation: string,
  node: unknown,
  currencyCode: string,
  where: string,
): CommerceVariant => {
  const variant = requireRecord(operation, node, where)
  const sku = optionalString(operation, variant.sku, `${where}.sku`)
  const inventory = variant.inventoryQuantity
  if (inventory !== undefined && inventory !== null && !Number.isInteger(inventory)) {
    throw invalidResponse(operation, `${where}.inventoryQuantity is not an integer`)
  }
  return {
    id: requireString(operation, variant.id, `${where}.id`),
    title: requireString(operation, variant.title, `${where}.title`),
    ...(sku ? { sku } : {}),
    price: { amount: requireAmount(operation, variant.price, `${where}.price`), currencyCode },
    ...(typeof inventory === 'number' ? { inventoryQuantity: inventory } : {}),
  }
}

/**
 * Maps a product and its FIRST page of variants. The caller completes the
 * variants when `variantsCursor` is set.
 * @param operation - The provider operation, for the error.
 * @param node - The `Product` node.
 * @param currencyCode - The shop's currency.
 * @param where - Its path, for the error.
 * @returns The product and the cursor of its next variant page, if any.
 */
export const mapProduct = (
  operation: string,
  node: unknown,
  currencyCode: string,
  where: string,
): { product: CommerceProduct; variantsCursor: string | undefined } => {
  const product = requireRecord(operation, node, where)
  const variants = readPage(operation, product.variants, `${where}.variants`)
  const media = requireRecord(operation, product.media, `${where}.media`)
  if (!Array.isArray(media.nodes)) {
    throw invalidResponse(operation, `${where}.media.nodes is not a list`)
  }
  // Non-image media (videos, 3D models) come back as empty objects; an image
  // still processing has a null `image`.
  const images = media.nodes.flatMap((item, index) => {
    if (!isRecord(item) || !isRecord(item.image)) return []
    return [requireString(operation, item.image.url, `${where}.media.nodes[${index}].image.url`)]
  })
  const description = optionalString(operation, product.description, `${where}.description`)
  const updatedAt = optionalString(operation, product.updatedAt, `${where}.updatedAt`)
  return {
    product: {
      id: requireString(operation, product.id, `${where}.id`),
      handle: requireString(operation, product.handle, `${where}.handle`),
      title: requireString(operation, product.title, `${where}.title`),
      ...(description ? { description } : {}),
      status: mapProductStatus(requireString(operation, product.status, `${where}.status`)),
      variants: variants.nodes.map((variant, index) =>
        mapVariant(operation, variant, currencyCode, `${where}.variants.nodes[${index}]`),
      ),
      images,
      tags: stringList(operation, product.tags, `${where}.tags`),
      ...(updatedAt ? { updatedAt } : {}),
    },
    variantsCursor: variants.nextCursor,
  }
}

/**
 * Maps an order line item.
 * @param operation - The provider operation, for the error.
 * @param node - The `LineItem` node.
 * @param where - Its path, for the error.
 * @returns The line item.
 */
export const mapLineItem = (
  operation: string,
  node: unknown,
  where: string,
): CommerceOrderLineItem => {
  const item = requireRecord(operation, node, where)
  if (!Number.isInteger(item.quantity)) {
    throw invalidResponse(operation, `${where}.quantity is not an integer`)
  }
  const sku = optionalString(operation, item.sku, `${where}.sku`)
  return {
    id: requireString(operation, item.id, `${where}.id`),
    title: requireString(operation, item.title, `${where}.title`),
    quantity: item.quantity as number,
    ...(sku ? { sku } : {}),
    price: shopMoney(operation, item.originalUnitPriceSet, `${where}.originalUnitPriceSet`),
  }
}

/**
 * Maps an order and its FIRST page of line items. The caller completes the
 * line items when `lineItemsCursor` is set.
 * @param operation - The provider operation, for the error.
 * @param node - The `Order` node.
 * @param where - Its path, for the error.
 * @returns The order and the cursor of its next line item page, if any.
 */
export const mapOrder = (
  operation: string,
  node: unknown,
  where: string,
): { order: CommerceOrder; lineItemsCursor: string | undefined } => {
  const order = requireRecord(operation, node, where)
  const lineItems = readPage(operation, order.lineItems, `${where}.lineItems`)
  const email = optionalString(operation, order.email, `${where}.email`)
  const financialStatus = lowerEnum(
    operation,
    order.displayFinancialStatus,
    `${where}.displayFinancialStatus`,
  )
  const fulfillmentStatus = lowerEnum(
    operation,
    order.displayFulfillmentStatus,
    `${where}.displayFulfillmentStatus`,
  )
  const createdAt = optionalString(operation, order.createdAt, `${where}.createdAt`)
  return {
    order: {
      id: requireString(operation, order.id, `${where}.id`),
      name: requireString(operation, order.name, `${where}.name`),
      ...(email ? { email } : {}),
      ...(financialStatus ? { financialStatus } : {}),
      ...(fulfillmentStatus ? { fulfillmentStatus } : {}),
      totalPrice: shopMoney(operation, order.totalPriceSet, `${where}.totalPriceSet`),
      lineItems: lineItems.nodes.map((item, index) =>
        mapLineItem(operation, item, `${where}.lineItems.nodes[${index}]`),
      ),
      ...(createdAt ? { createdAt } : {}),
    },
    lineItemsCursor: lineItems.nextCursor,
  }
}

/**
 * Maps a customer.
 * @param operation - The provider operation, for the error.
 * @param node - The `Customer` node.
 * @param where - Its path, for the error.
 * @returns The customer.
 */
export const mapCustomer = (operation: string, node: unknown, where: string): CommerceCustomer => {
  const customer = requireRecord(operation, node, where)
  const emailAddress = optionalRecord(
    operation,
    customer.defaultEmailAddress,
    `${where}.defaultEmailAddress`,
  )
  const phoneNumber = optionalRecord(
    operation,
    customer.defaultPhoneNumber,
    `${where}.defaultPhoneNumber`,
  )
  const email = optionalString(
    operation,
    emailAddress?.emailAddress,
    `${where}.defaultEmailAddress.emailAddress`,
  )
  const phone = optionalString(
    operation,
    phoneNumber?.phoneNumber,
    `${where}.defaultPhoneNumber.phoneNumber`,
  )
  const firstName = optionalString(operation, customer.firstName, `${where}.firstName`)
  const lastName = optionalString(operation, customer.lastName, `${where}.lastName`)
  return {
    id: requireString(operation, customer.id, `${where}.id`),
    ...(email ? { email } : {}),
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
    ...(phone ? { phone } : {}),
    tags: stringList(operation, customer.tags, `${where}.tags`),
  }
}
