/**
 * Shopify record ids: GraphQL global ids (`gid://shopify/Product/123`) and
 * the bare numeric ids webhook payloads and the REST API use.
 *
 * @module
 */

/** The Shopify resource types this bond reads. */
export type ShopifyResource = 'Product' | 'ProductVariant' | 'Order' | 'LineItem' | 'Customer'

/** A Shopify numeric id: 1–20 digits. */
const NUMERIC_ID = /^\d{1,20}$/

/** A Shopify global id: resource type and numeric id. */
const GLOBAL_ID = /^gid:\/\/shopify\/([A-Za-z]+)\/(\d{1,20})$/

/**
 * Converts an id a caller passed into the global id of the given resource.
 *
 * Accepts the global id itself (`'gid://shopify/Product/123'`) or the bare
 * numeric id (`'123'`, as in webhook payloads). Anything else — another
 * resource's global id, a handle, an order name such as `'#1001'`, an email
 * — cannot name a record of this resource.
 *
 * @param id - The caller's id.
 * @param resource - The resource the id must name.
 * @returns The global id, or `undefined` when the value cannot name a record of that resource.
 */
export const toShopifyGid = (id: unknown, resource: ShopifyResource): string | undefined => {
  if (typeof id !== 'string') return undefined
  const value = id.trim()
  if (NUMERIC_ID.test(value)) return `gid://shopify/${resource}/${value}`
  const match = GLOBAL_ID.exec(value)
  return match && match[1] === resource ? value : undefined
}
