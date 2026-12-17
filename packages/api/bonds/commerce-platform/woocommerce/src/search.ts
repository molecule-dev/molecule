/**
 * List options → WooCommerce REST query parameters: page size, the opaque
 * page cursor, and the caller's `query` filters, checked against the
 * filters WooCommerce documents for each list.
 *
 * @see https://woocommerce.github.io/woocommerce-rest-api-docs/#list-all-products
 * @see https://woocommerce.github.io/woocommerce-rest-api-docs/#list-all-orders
 *
 * @module
 */

import type { CommerceListOptions } from '@molecule/api-commerce-platform'

import { isRecord } from './errors.js'

/** The largest page WooCommerce serves (`per_page`). */
export const WOOCOMMERCE_PAGE_MAX = 100

/** The page size used when `limit` is not given. */
export const WOOCOMMERCE_DEFAULT_PAGE_SIZE = 20

/** The filters `listProducts` accepts in `query` (WooCommerce's documented product list parameters). */
export const WOOCOMMERCE_PRODUCT_FILTERS: readonly string[] = [
  'search',
  'after',
  'before',
  'modified_after',
  'modified_before',
  'dates_are_gmt',
  'exclude',
  'include',
  'parent',
  'parent_exclude',
  'slug',
  'status',
  'type',
  'sku',
  'featured',
  'category',
  'tag',
  'shipping_class',
  'attribute',
  'attribute_term',
  'tax_class',
  'on_sale',
  'min_price',
  'max_price',
  'stock_status',
  'orderby',
  'order',
]

/**
 * The filters `listOrders` accepts in `query` (WooCommerce's documented order
 * list parameters, minus `orderby` / `order`: orders always list newest first).
 */
export const WOOCOMMERCE_ORDER_FILTERS: readonly string[] = [
  'search',
  'after',
  'before',
  'modified_after',
  'modified_before',
  'dates_are_gmt',
  'exclude',
  'include',
  'parent',
  'parent_exclude',
  'status',
  'customer',
  'product',
]

/** A cursor this bond issued: the number of the next page. */
const CURSOR_FORMAT = /^page:([1-9]\d{0,8})$/

/** The query parameters of one list call. */
export interface ListParams {
  /** The page number requested (1 for the first page). */
  page: number
  /** The page size requested. */
  perPage: number
  /** Every parameter to send, paging included. */
  params: URLSearchParams
}

/**
 * Encodes one value for a `query` string so it stays ONE value and can never
 * add filters of its own.
 *
 * `query` is a URL query string of WooCommerce filters (`status=publish&search=…`).
 * Put user input in it only through this helper: without it, a search box
 * value such as `tee&status=draft` adds a `status=draft` filter and lists
 * unpublished products.
 *
 * @example
 * ```typescript
 * const searchText = 'tee&status=draft' // what the user typed
 * await listProducts({ query: `status=publish&search=${quoteSearchValue(searchText)}` })
 * // sends: status=publish&search=tee%26status%3Ddraft — one literal search term
 * ```
 *
 * @param value - The raw user input.
 * @returns The value, percent-encoded.
 * @throws {TypeError} When `value` is not a string (e.g. a repeated query parameter, an array).
 */
export const quoteSearchValue = (value: string): string => {
  if (typeof value !== 'string') {
    throw new TypeError(
      'quoteSearchValue expects a string — read a single query parameter value, not an array',
    )
  }
  return encodeURIComponent(value)
}

/**
 * Reads an optional string option; `null` and `''` read as absent.
 * @param operation - The provider operation, for the error.
 * @param name - The option name, for the error.
 * @param value - The value.
 * @returns The string, or `undefined`.
 * @throws {TypeError} When the value is neither absent nor a string.
 */
const optionalStringOption = (
  operation: string,
  name: string,
  value: unknown,
): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new TypeError(
      `${operation} ${name} must be a string — pass one query parameter value, not an array or object`,
    )
  }
  return value
}

/**
 * Reads the page a cursor names.
 * @param operation - The provider operation, for the error.
 * @param cursor - The caller's cursor.
 * @returns The page number (1 when there is no cursor).
 * @throws {TypeError} When the cursor is not one this bond issued.
 */
const cursorPage = (operation: string, cursor: string | undefined): number => {
  if (cursor === undefined) return 1
  const match = CURSOR_FORMAT.exec(cursor.trim())
  if (!match) {
    throw new TypeError(
      `${operation} cursor must be the nextCursor of a previous ${operation} page, passed back ` +
        'unchanged — omit it for the first page',
    )
  }
  return Number(match[1])
}

/**
 * Converts list options into query parameters. `limit` is clamped to
 * 1–{@link WOOCOMMERCE_PAGE_MAX} (default {@link WOOCOMMERCE_DEFAULT_PAGE_SIZE};
 * a numeric string is read as its number), and every filter in `query` must
 * be one of `filters` — WordPress silently ignores a parameter it does not
 * know, which would return an UNFILTERED list (drafts included).
 * @param operation - The provider operation, for errors.
 * @param options - The caller's options.
 * @param filters - The filters this list accepts.
 * @returns The page, page size and parameters to send.
 * @throws {TypeError} When `options`, `cursor` or `query` is malformed, or `query` names a filter this list does not accept.
 */
export const listParams = (
  operation: string,
  options: CommerceListOptions | undefined,
  filters: readonly string[],
): ListParams => {
  if (options !== undefined && options !== null && !isRecord(options)) {
    throw new TypeError(`${operation} options must be an object such as { limit, cursor, query }`)
  }
  const rawLimit =
    options?.limit === undefined || options.limit === null
      ? WOOCOMMERCE_DEFAULT_PAGE_SIZE
      : Number(options.limit)
  const perPage = Number.isFinite(rawLimit)
    ? Math.min(WOOCOMMERCE_PAGE_MAX, Math.max(1, Math.floor(rawLimit)))
    : WOOCOMMERCE_DEFAULT_PAGE_SIZE
  const page = cursorPage(operation, optionalStringOption(operation, 'cursor', options?.cursor))
  const query = optionalStringOption(operation, 'query', options?.query)

  const params = new URLSearchParams()
  for (const [key, value] of new URLSearchParams(query ?? '')) {
    const name = key.endsWith('[]') ? key.slice(0, -2) : key
    if (!filters.includes(name)) {
      throw new TypeError(
        `${operation} query has the unknown filter "${key.slice(0, 60)}". query is a URL query ` +
          'string of WooCommerce filters, e.g. status=publish&search=${quoteSearchValue(text)} — ' +
          `allowed: ${filters.join(', ')}`,
      )
    }
    params.append(key, value)
  }
  params.set('page', String(page))
  params.set('per_page', String(perPage))
  return { page, perPage, params }
}

/**
 * Works out the next page's cursor from WordPress's paging headers:
 * `X-WP-TotalPages`, else a `Link: <…>; rel="next"` header, else a full
 * page (a following empty page then ends the list).
 * @param list - The page that was requested and how many records it held.
 * @param list.page - The page number requested.
 * @param list.perPage - The page size requested.
 * @param list.count - How many records the page held.
 * @param headers - The response headers.
 * @returns The next page's cursor, or `undefined` on the last page.
 */
export const nextCursor = (
  list: { page: number; perPage: number; count: number },
  headers: Headers,
): string | undefined => {
  const totalPages = headers.get('x-wp-totalpages')?.trim()
  const hasNext =
    totalPages && /^\d+$/.test(totalPages)
      ? list.page < Number(totalPages)
      : headers.has('link')
        ? /<[^>]*>\s*;\s*rel="?next"?/i.test(headers.get('link') ?? '')
        : list.count >= list.perPage && list.count > 0
  return hasNext ? `page:${list.page + 1}` : undefined
}
