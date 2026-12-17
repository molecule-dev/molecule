/**
 * Shared test helpers: a recorded global `fetch` mock, a clean WooCommerce
 * environment, a URL-routed responder, and builders for WooCommerce REST
 * records.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

import { resetWooCommerceCurrencyCache } from '../currency.js'

/** The mocked global `fetch` the bond calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The site every test runs against. */
export const SITE = 'https://shop.example.com'

/** The REST API root for {@link SITE}. */
export const API = `${SITE}/wp-json/wc/v3`

/** The consumer key every test runs with. */
export const KEY = 'ck_' + '1111111111111111111111111111111111111111'

/** The consumer secret every test runs with. */
export const SECRET = 'cs_' + '2222222222222222222222222222222222222222'

/** The `Authorization` header those credentials produce. */
export const BASIC = `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString('base64')}`

/** Every environment variable the bond reads. */
const WOOCOMMERCE_KEYS = [
  'WOOCOMMERCE_URL',
  'WOOCOMMERCE_CONSUMER_KEY',
  'WOOCOMMERCE_CONSUMER_SECRET',
  'WOOCOMMERCE_WEBHOOK_SECRET',
  'WOOCOMMERCE_BASE_URL',
]

/**
 * Restores a clean environment (site + keys), a fresh fetch mock and an
 * empty currency cache around every test of the calling `describe`.
 */
export const useWooTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    resetWooCommerceCurrencyCache()
    process.env = { ...originalEnv }
    for (const key of WOOCOMMERCE_KEYS) delete process.env[key]
    process.env.WOOCOMMERCE_URL = SITE
    process.env.WOOCOMMERCE_CONSUMER_KEY = KEY
    process.env.WOOCOMMERCE_CONSUMER_SECRET = SECRET
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    resetWooCommerceCurrencyCache()
    process.env = originalEnv
  })
}

/**
 * Builds a JSON response.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra headers.
 * @returns The response.
 */
export const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * Builds a list response with WordPress's paging headers.
 * @param records - The records on the page.
 * @param totalPages - The `X-WP-TotalPages` value.
 * @returns The response.
 */
export const listResponse = (records: unknown[], totalPages = 1): Response =>
  jsonResponse(200, records, {
    'X-WP-Total': String(records.length),
    'X-WP-TotalPages': String(totalPages),
  })

/**
 * Builds WooCommerce's answer for an id no record has.
 * @param code - The error code.
 * @returns The response.
 */
export const invalidIdResponse = (code = 'woocommerce_rest_product_invalid_id'): Response =>
  jsonResponse(404, { code, message: 'Invalid ID.', data: { status: 404 } })

/**
 * Builds the store currency response.
 * @param code - The currency code.
 * @returns The response.
 */
export const currencyResponse = (code = 'USD'): Response =>
  jsonResponse(200, { code, name: 'United States (US) dollar', symbol: '&#36;' })

/** A responder: returns the response for a URL path (without the API root), or `undefined` for none. */
export type Route = (path: string, url: URL) => Response | undefined

/**
 * Answers fetch calls by URL path (below {@link API}), so concurrent calls
 * get the right response in any order. An unrouted call fails the test.
 * @param routes - Path → response (a function builds a fresh response per call).
 */
export const route = (routes: Record<string, Response | (() => Response)>): void => {
  mockFetch.mockImplementation(async (input) => {
    const url = new URL(String(input))
    const path = url.pathname.replace('/wp-json/wc/v3', '')
    const key = url.search ? `${path}${url.search}` : path
    const handler = routes[key] ?? routes[path]
    if (handler === undefined) throw new Error(`unrouted fetch: ${String(input)}`)
    return typeof handler === 'function' ? handler() : handler.clone()
  })
}

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/** One fetch call, decoded. */
export interface RecordedCall {
  /** The full URL. */
  url: URL
  /** The path below the API root. */
  path: string
  /** HTTP method. */
  method: string
  /** The request headers. */
  headers: Headers
  /** The raw init. */
  init: RequestInit
}

/**
 * Decodes every fetch call made so far.
 * @returns The calls, in order.
 */
export const recordedCalls = (): RecordedCall[] =>
  mockFetch.mock.calls.map(([input, init = {}]) => {
    const url = new URL(String(input))
    return {
      url,
      path: url.pathname.replace('/wp-json/wc/v3', ''),
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      init,
    }
  })

/**
 * Returns the first call to a path, failing the test when there is none.
 * @param path - The path below the API root.
 * @returns The call.
 */
export const callTo = (path: string): RecordedCall => {
  const call = recordedCalls().find((recorded) => recorded.path === path)
  expect(call, `fetch call to ${path}`).toBeDefined()
  return call as RecordedCall
}

/**
 * Runs a call that must throw and returns what it threw.
 * @param run - The call expected to reject (or throw).
 * @returns The rejection value.
 */
export const rejectionOf = async (run: () => unknown): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to reject, but it resolved')
}

/**
 * Builds a simple product record.
 * @param id - The product id.
 * @param overrides - Fields to replace.
 * @returns The record.
 */
export const productRecord = (
  id: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  name: `Product ${id}`,
  slug: `product-${id}`,
  type: 'simple',
  status: 'publish',
  catalog_visibility: 'visible',
  description: `<p>Description ${id}</p>`,
  short_description: '',
  sku: `SKU-${id}`,
  price: '19.99',
  regular_price: '19.99',
  sale_price: '',
  manage_stock: true,
  stock_quantity: 5,
  date_modified_gmt: '2026-12-17T15:00:00',
  images: [{ id: 1, src: `https://shop.example.com/p${id}.jpg`, alt: '' }],
  tags: [{ id: 3, name: 'summer', slug: 'summer' }],
  variations: [],
  ...overrides,
})

/**
 * Builds a variation record.
 * @param id - The variation id.
 * @param overrides - Fields to replace.
 * @returns The record.
 */
export const variationRecord = (
  id: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  status: 'publish',
  sku: `SKU-${id}`,
  price: '25.00',
  manage_stock: 'parent',
  stock_quantity: 7,
  attributes: [
    { id: 1, name: 'Size', option: 'Large' },
    { id: 2, name: 'Color', option: 'Blue' },
  ],
  ...overrides,
})

/**
 * Builds a line item record.
 * @param id - The line item id.
 * @param overrides - Fields to replace.
 * @returns The record.
 */
export const lineItemRecord = (
  id: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  name: `Item ${id}`,
  product_id: 10,
  variation_id: 0,
  quantity: 2,
  subtotal: '20.00',
  subtotal_tax: '2.00',
  total: '18.00',
  total_tax: '1.80',
  sku: `SKU-${id}`,
  price: 9,
  ...overrides,
})

/**
 * Builds an order record.
 * @param id - The order id.
 * @param overrides - Fields to replace.
 * @returns The record.
 */
export const orderRecord = (
  id: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  number: String(id),
  status: 'processing',
  currency: 'EUR',
  prices_include_tax: false,
  date_created_gmt: '2026-12-17T15:00:00',
  date_paid_gmt: '2026-12-17T15:01:00',
  total: '29.35',
  billing: { first_name: 'Ada', email: 'ada@example.com', phone: '+14155550100' },
  line_items: [lineItemRecord(id * 100 + 1)],
  refunds: [],
  ...overrides,
})

/**
 * Builds a customer record.
 * @param overrides - Fields to replace.
 * @returns The record.
 */
export const customerRecord = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: 7,
  email: 'ada@example.com',
  first_name: 'Ada',
  last_name: 'Lovelace',
  role: 'customer',
  username: 'ada',
  billing: { first_name: 'A', last_name: 'L', email: 'billing@example.com', phone: '+14155550100' },
  ...overrides,
})
