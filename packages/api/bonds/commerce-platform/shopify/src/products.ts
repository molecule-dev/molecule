/**
 * Products: list and read, with every variant.
 *
 * @module
 */

import type {
  CommerceListOptions,
  CommerceProduct,
  CommerceProductPage,
} from '@molecule/api-commerce-platform'

import { shopifyGraphql } from './client.js'
import { toShopifyGid } from './ids.js'
import { mapProduct, mapVariant, readPage, shopCurrency } from './mapping.js'
import { listVariables } from './options.js'
import { readRemaining } from './paging.js'
import {
  GET_PRODUCT,
  GET_VARIANTS_FIRST,
  LIST_PRODUCTS,
  LIST_VARIANTS_FIRST,
  MEDIA_FIRST,
  PRODUCT_PAGE_MAX,
  PRODUCT_VARIANTS_PAGE,
  VARIANTS_PAGE_FIRST,
} from './queries.js'

/**
 * Maps a product node and reads its remaining variants, if any.
 * @param operation - The provider operation.
 * @param node - The `Product` node.
 * @param currencyCode - The shop's currency.
 * @param where - Its path, for errors.
 * @returns The complete product, or `null` when it was deleted meanwhile.
 */
const completeProduct = async (
  operation: string,
  node: unknown,
  currencyCode: string,
  where: string,
): Promise<CommerceProduct | null> => {
  const { product, variantsCursor } = mapProduct(operation, node, currencyCode, where)
  if (variantsCursor === undefined) return product
  const rest = await readRemaining({
    operation,
    query: PRODUCT_VARIANTS_PAGE,
    root: 'product',
    field: 'variants',
    id: product.id,
    first: VARIANTS_PAGE_FIRST,
    after: variantsCursor,
    map: (variant, path) => mapVariant(operation, variant, currencyCode, path),
  })
  return rest === null ? null : { ...product, variants: [...product.variants, ...rest] }
}

/**
 * Lists one page of products (Shopify's default order: by id).
 * @param options - Page size (1–20, default 20), cursor and search query.
 * @returns The products, each with every variant, and the next page's cursor.
 */
export const listProducts = async (options?: CommerceListOptions): Promise<CommerceProductPage> => {
  const operation = 'listProducts'
  const { first, after, query } = listVariables(operation, options, PRODUCT_PAGE_MAX)
  const data = await shopifyGraphql({
    operation,
    query: LIST_PRODUCTS,
    variables: {
      first,
      after,
      query,
      variantsFirst: LIST_VARIANTS_FIRST,
      mediaFirst: MEDIA_FIRST,
    },
  })
  const currencyCode = shopCurrency(operation, data)
  const page = readPage(operation, data.products, 'products')
  const products: CommerceProduct[] = []
  for (const [index, node] of page.nodes.entries()) {
    const product = await completeProduct(operation, node, currencyCode, `products.nodes[${index}]`)
    if (product) products.push(product)
  }
  return { products, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }
}

/**
 * Reads one product with every variant.
 * @param id - The product's global id (`gid://shopify/Product/123`) or numeric id.
 * @returns The product, or `null` when none has that id (or the id cannot name a product).
 */
export const getProduct = async (id: string): Promise<CommerceProduct | null> => {
  const operation = 'getProduct'
  const gid = toShopifyGid(id, 'Product')
  if (!gid) return null
  const data = await shopifyGraphql({
    operation,
    query: GET_PRODUCT,
    variables: { id: gid, variantsFirst: GET_VARIANTS_FIRST, mediaFirst: MEDIA_FIRST },
  })
  if (data.product === null || data.product === undefined) return null
  return completeProduct(operation, data.product, shopCurrency(operation, data), 'product')
}
