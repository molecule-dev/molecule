/**
 * Shared test helpers: a recorded global `fetch` mock, a clean Shopify
 * environment, and builders for Shopify GraphQL responses and nodes.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

import { resetShopifyTokenCache } from '../auth.js'

/** The mocked global `fetch` the bond calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The store every test runs against. */
export const STORE = 'molecule-test.myshopify.com'

/** The static access token every test runs with unless it removes it. */
export const TOKEN = 'shpat_' + '11111111222222223333333344444444'

/** The GraphQL endpoint for the default API version. */
export const GRAPHQL_URL = `https://${STORE}/admin/api/2025-04/graphql.json`

/** The OAuth token endpoint. */
export const TOKEN_URL = `https://${STORE}/admin/oauth/access_token`

/** Every environment variable the bond reads. */
const SHOPIFY_KEYS = [
  'SHOPIFY_STORE_DOMAIN',
  'SHOPIFY_ACCESS_TOKEN',
  'SHOPIFY_CLIENT_ID',
  'SHOPIFY_CLIENT_SECRET',
  'SHOPIFY_WEBHOOK_SECRET',
  'SHOPIFY_API_VERSION',
  'SHOPIFY_BASE_URL',
]

/**
 * Restores a clean environment (store + static token), a fresh fetch mock
 * and an empty token cache around every test of the calling `describe`.
 */
export const useShopifyTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    resetShopifyTokenCache()
    process.env = { ...originalEnv }
    for (const key of SHOPIFY_KEYS) delete process.env[key]
    process.env.SHOPIFY_STORE_DOMAIN = STORE
    process.env.SHOPIFY_ACCESS_TOKEN = TOKEN
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    resetShopifyTokenCache()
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
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-123', ...headers },
  })

/**
 * Builds a successful GraphQL response.
 * @param data - The `data` object.
 * @returns The response.
 */
export const dataResponse = (data: Record<string, unknown>): Response =>
  jsonResponse(200, {
    data,
    extensions: {
      cost: {
        requestedQueryCost: 100,
        actualQueryCost: 10,
        throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1990, restoreRate: 100 },
      },
    },
  })

/**
 * Builds Shopify's THROTTLED GraphQL response.
 * @param requested - The query's requested cost.
 * @param available - The points left in the bucket.
 * @param restoreRate - The points restored per second.
 * @returns The response.
 */
export const throttledResponse = (requested = 700, available = 400, restoreRate = 100): Response =>
  jsonResponse(200, {
    errors: [
      {
        message: 'Throttled',
        extensions: { code: 'THROTTLED', documentation: 'https://shopify.dev/api/usage/limits' },
      },
    ],
    extensions: {
      cost: {
        requestedQueryCost: requested,
        actualQueryCost: null,
        throttleStatus: {
          maximumAvailable: 2000,
          currentlyAvailable: available,
          restoreRate,
        },
      },
    },
  })

/**
 * Builds a client credentials token response.
 * @param token - The access token.
 * @param expiresIn - Seconds until it expires.
 * @returns The response.
 */
export const tokenResponse = (token: string, expiresIn = 86_399): Response =>
  jsonResponse(200, {
    access_token: token,
    scope: 'read_products,read_orders',
    expires_in: expiresIn,
  })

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
  url: string
  /** HTTP method. */
  method: string
  /** The request headers. */
  headers: Headers
  /** The raw body text. */
  rawBody: string
  /** The GraphQL document, for a GraphQL call. */
  query: string | undefined
  /** The GraphQL variables, for a GraphQL call. */
  variables: Record<string, unknown> | undefined
  /** The raw init. */
  init: RequestInit
}

/**
 * Decodes every fetch call made so far.
 * @returns The calls, in order.
 */
export const recordedCalls = (): RecordedCall[] =>
  mockFetch.mock.calls.map(([input, init = {}]) => {
    const rawBody = typeof init.body === 'string' ? init.body : ''
    const isGraphql = String(input).endsWith('/graphql.json')
    const parsed = isGraphql && rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}
    return {
      url: String(input),
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      rawBody,
      query: typeof parsed.query === 'string' ? parsed.query : undefined,
      variables: (parsed.variables as Record<string, unknown> | undefined) ?? undefined,
      init,
    }
  })

/**
 * Returns the n-th decoded call, failing the test when it does not exist.
 * @param index - The call index.
 * @returns The call.
 */
export const callAt = (index: number): RecordedCall => {
  const call = recordedCalls()[index]
  expect(call, `fetch call #${index}`).toBeDefined()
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
 * Builds a connection the way Shopify returns it.
 * @param nodes - The nodes.
 * @param endCursor - The cursor of the next page; omit for the last page.
 * @returns The connection.
 */
export const connection = (nodes: unknown[], endCursor?: string): Record<string, unknown> => ({
  nodes,
  pageInfo: { hasNextPage: endCursor !== undefined, endCursor: endCursor ?? null },
})

/**
 * Builds a `ProductVariant` node.
 * @param n - A number distinguishing the variant.
 * @param overrides - Fields to replace.
 * @returns The node.
 */
export const variantNode = (
  n: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: `gid://shopify/ProductVariant/${n}`,
  title: `Variant ${n}`,
  sku: `SKU-${n}`,
  price: '19.99',
  inventoryQuantity: n,
  ...overrides,
})

/**
 * Builds a `Product` node.
 * @param n - A number distinguishing the product.
 * @param overrides - Fields to replace.
 * @returns The node.
 */
export const productNode = (
  n: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: `gid://shopify/Product/${n}`,
  handle: `product-${n}`,
  title: `Product ${n}`,
  description: `Description ${n}`,
  status: 'ACTIVE',
  tags: ['summer'],
  updatedAt: '2026-12-17T15:00:00Z',
  media: { nodes: [{ image: { url: `https://cdn.shopify.com/p${n}.jpg` } }] },
  variants: connection([variantNode(n * 100 + 1)]),
  ...overrides,
})

/**
 * Builds a `LineItem` node.
 * @param n - A number distinguishing the line item.
 * @param overrides - Fields to replace.
 * @returns The node.
 */
export const lineItemNode = (
  n: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: `gid://shopify/LineItem/${n}`,
  title: `Item ${n}`,
  quantity: 2,
  sku: `SKU-${n}`,
  originalUnitPriceSet: { shopMoney: { amount: '10.0', currencyCode: 'USD' } },
  ...overrides,
})

/**
 * Builds an `Order` node.
 * @param n - A number distinguishing the order.
 * @param overrides - Fields to replace.
 * @returns The node.
 */
export const orderNode = (
  n: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: `gid://shopify/Order/${n}`,
  name: `#${1000 + n}`,
  email: 'ada@example.com',
  displayFinancialStatus: 'PAID',
  displayFulfillmentStatus: 'UNFULFILLED',
  createdAt: '2026-12-17T15:00:00Z',
  totalPriceSet: { shopMoney: { amount: '20.0', currencyCode: 'USD' } },
  lineItems: connection([lineItemNode(n * 100 + 1)]),
  ...overrides,
})

/**
 * Builds a `Customer` node.
 * @param overrides - Fields to replace.
 * @returns The node.
 */
export const customerNode = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'gid://shopify/Customer/7',
  firstName: 'Ada',
  lastName: 'Lovelace',
  tags: ['vip'],
  defaultEmailAddress: { emailAddress: 'ada@example.com' },
  defaultPhoneNumber: { phoneNumber: '+14155550100' },
  ...overrides,
})
