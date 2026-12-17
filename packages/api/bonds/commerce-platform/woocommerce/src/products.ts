/**
 * Products: list and read, with every sellable variant.
 *
 * @module
 */

import type {
  CommerceListOptions,
  CommerceProduct,
  CommerceProductPage,
} from '@molecule/api-commerce-platform'

import { wooGet, wooGetOrNull } from './client.js'
import { storeCurrency } from './currency.js'
import { invalidResponse, isRecord } from './errors.js'
import { toWooId } from './ids.js'
import { hasVariations, mapProduct, requireList } from './mapping.js'
import {
  listParams,
  nextCursor,
  WOOCOMMERCE_PAGE_MAX,
  WOOCOMMERCE_PRODUCT_FILTERS,
} from './search.js'

/** How many products of one list page read their variations at the same time. */
export const WOOCOMMERCE_VARIATION_CONCURRENCY = 4

/** The most variation pages read for one product (100 variations each). */
const MAX_VARIATION_PAGES = 100

/**
 * Reads every variation of a product, page by page.
 * @param operation - The provider operation.
 * @param productId - The product's id.
 * @returns The variation records, or `null` when the product no longer exists.
 */
const readVariations = async (operation: string, productId: string): Promise<unknown[] | null> => {
  const variations: unknown[] = []
  for (let page = 1; page <= MAX_VARIATION_PAGES; page += 1) {
    const result = await wooGetOrNull({
      operation,
      path: `/products/${productId}/variations`,
      params: new URLSearchParams({ page: String(page), per_page: String(WOOCOMMERCE_PAGE_MAX) }),
    })
    if (!result) return null
    const list = requireList(operation, result.data, `products/${productId}/variations`)
    variations.push(...list)
    const more = nextCursor(
      { page, perPage: WOOCOMMERCE_PAGE_MAX, count: list.length },
      result.headers,
    )
    if (!more) return variations
  }
  throw invalidResponse(
    operation,
    `products/${productId}/variations did not end after ${MAX_VARIATION_PAGES} pages`,
  )
}

/**
 * Maps a product record, reading its variations first when it has any.
 * @param operation - The provider operation.
 * @param node - The product record.
 * @param currencyCode - The store's currency.
 * @param where - Its path, for errors.
 * @returns The complete product, or `null` when it was deleted meanwhile.
 */
const completeProduct = async (
  operation: string,
  node: unknown,
  currencyCode: string,
  where: string,
): Promise<CommerceProduct | null> => {
  if (!hasVariations(operation, node, where)) {
    return mapProduct(operation, node, currencyCode, undefined, where)
  }
  const id = isRecord(node) ? toWooId(node.id) : undefined
  if (!id) throw invalidResponse(operation, `${where}.id is not a record id`)
  const variations = await readVariations(operation, id)
  return variations === null ? null : mapProduct(operation, node, currencyCode, variations, where)
}

/**
 * Runs `task` over `items` with at most `limit` running at once, keeping order.
 * @param items - The inputs.
 * @param limit - The most tasks running at once.
 * @param task - The work for one input.
 * @returns The results, in input order.
 */
const mapConcurrently = async <T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await task(items[index] as T, index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/**
 * Lists one page of products (WooCommerce's default order: newest first; all
 * statuses except trashed — filter with `status=publish` for a storefront).
 * @param options - Page size (1–100, default 20), cursor and `query` filters.
 * @returns The products, each with every sellable variant, and the next page's cursor.
 */
export const listProducts = async (options?: CommerceListOptions): Promise<CommerceProductPage> => {
  const operation = 'listProducts'
  const { page, perPage, params } = listParams(operation, options, WOOCOMMERCE_PRODUCT_FILTERS)
  const [result, currencyCode] = await Promise.all([
    wooGet({ operation, path: '/products', params }),
    storeCurrency(operation),
  ])
  const list = requireList(operation, result.data, 'products')
  const completed = await mapConcurrently(list, WOOCOMMERCE_VARIATION_CONCURRENCY, (node, index) =>
    completeProduct(operation, node, currencyCode, `products[${index}]`),
  )
  const cursor = nextCursor({ page, perPage, count: list.length }, result.headers)
  return {
    products: completed.filter((product): product is CommerceProduct => product !== null),
    ...(cursor ? { nextCursor: cursor } : {}),
  }
}

/**
 * Reads one product, with every sellable variant.
 * @param id - The product id (`'123'`). A variation's id is not a product id.
 * @returns The product, or `null` when no product has that id.
 */
export const getProduct = async (id: string): Promise<CommerceProduct | null> => {
  const operation = 'getProduct'
  const productId = toWooId(id)
  if (!productId) return null
  const [result, currencyCode] = await Promise.all([
    wooGetOrNull({ operation, path: `/products/${productId}` }),
    storeCurrency(operation),
  ])
  if (!result || (isRecord(result.data) && result.data.type === 'variation')) return null
  return completeProduct(operation, result.data, currencyCode, 'product')
}
