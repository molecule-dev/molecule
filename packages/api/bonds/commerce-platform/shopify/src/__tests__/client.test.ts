/**
 * Tests for the GraphQL client: request shape, every failure channel,
 * throttle retries and telemetry.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import {
  SHOPIFY_MAX_THROTTLE_WAIT_MS,
  SHOPIFY_THROTTLE_RETRIES,
  SHOPIFY_TIMEOUT_MS,
  ShopifyApiError,
  shopifyGraphql,
} from '../index.js'
import {
  callAt,
  dataResponse,
  GRAPHQL_URL,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  STORE,
  throttledResponse,
  TOKEN,
  useShopifyTestEnv,
} from './helpers.js'

const QUERY = 'query Probe($id: ID!) { product(id: $id) { id } }'

/**
 * Runs the probe query.
 * @param variables - The variables to send.
 * @returns The data.
 */
const probe = (
  variables: Record<string, unknown> = { id: 'gid://shopify/Product/1' },
): Promise<Record<string, unknown>> =>
  shopifyGraphql({ operation: 'probe', query: QUERY, variables })

/**
 * Asserts a value is a ShopifyApiError that is NOT tagged for the error middleware.
 * @param error - The thrown value.
 * @returns The error.
 */
const asApiError = (error: unknown): ShopifyApiError => {
  expect(error).toBeInstanceOf(ShopifyApiError)
  expect(error).toBeInstanceOf(Error)
  expect('statusCode' in (error as object)).toBe(false)
  expect('errorKey' in (error as object)).toBe(false)
  return error as ShopifyApiError
}

describe('shopifyGraphql', () => {
  useShopifyTestEnv()

  describe('request', () => {
    it('POSTs the document and variables as JSON with the access token header', async () => {
      respondWith(dataResponse({ product: { id: 'gid://shopify/Product/1' } }))

      await expect(probe()).resolves.toEqual({ product: { id: 'gid://shopify/Product/1' } })

      const call = callAt(0)
      expect(call.url).toBe(GRAPHQL_URL)
      expect(call.method).toBe('POST')
      expect(call.headers.get('x-shopify-access-token')).toBe(TOKEN)
      expect(call.headers.get('content-type')).toBe('application/json')
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.headers.has('authorization')).toBe(false)
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
      expect(call.query).toBe(QUERY)
      expect(call.variables).toEqual({ id: 'gid://shopify/Product/1' })
    })

    it('sends caller values ONLY as variables, never inside the document', async () => {
      const hostile = '") { id } shop { name } #'
      respondWith(dataResponse({ product: null }))

      await probe({ id: hostile })

      expect(callAt(0).query).toBe(QUERY)
      expect(callAt(0).query).not.toContain(hostile)
      expect(callAt(0).variables).toEqual({ id: hostile })
    })

    it('sends an empty variables object when none are given', async () => {
      respondWith(dataResponse({ shop: {} }))

      await shopifyGraphql({ operation: 'probe', query: 'query { shop { name } }' })

      expect(callAt(0).variables).toEqual({})
    })

    it('reads the store, version and token on each call', async () => {
      respondWith(dataResponse({ shop: {} }), dataResponse({ shop: {} }))

      await probe()
      process.env.SHOPIFY_STORE_DOMAIN = 'second-store.myshopify.com'
      process.env.SHOPIFY_API_VERSION = '2026-10'
      process.env.SHOPIFY_ACCESS_TOKEN = 'shpat_rotated'
      await probe()

      expect(callAt(1).url).toBe(
        'https://second-store.myshopify.com/admin/api/2026-10/graphql.json',
      )
      expect(callAt(1).headers.get('x-shopify-access-token')).toBe('shpat_rotated')
    })

    it('calls SHOPIFY_BASE_URL instead of the store origin', async () => {
      process.env.SHOPIFY_BASE_URL = 'http://127.0.0.1:4010/mock'
      respondWith(dataResponse({ shop: {} }))

      await probe()

      expect(callAt(0).url).toBe('http://127.0.0.1:4010/mock/admin/api/2025-04/graphql.json')
    })

    it('uses a 15 second timeout', () => {
      expect(SHOPIFY_TIMEOUT_MS).toBe(15_000)
    })
  })

  describe('HTTP errors', () => {
    it("throws Shopify's 401 message with the status and request id", async () => {
      respondWith(
        jsonResponse(401, {
          errors: '[API] Invalid API key or access token (unrecognized login or wrong password)',
        }),
      )

      const error = asApiError(await rejectionOf(probe))

      expect(error.status).toBe(401)
      expect(error.operation).toBe('probe')
      expect(error.requestId).toBe('req-123')
      expect(error.message).toBe(
        'Shopify API error 401 during probe: [API] Invalid API key or access token ' +
          '(unrecognized login or wrong password)',
      )
      expect(error.message).not.toContain(TOKEN)
      expect(error.errors).toEqual([
        {
          message: '[API] Invalid API key or access token (unrecognized login or wrong password)',
        },
      ])
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'commerce-platform-shopify',
        operation: 'probe',
        error: { name: 'ShopifyHttp401' },
      })
    })

    it('keeps the start of a non-JSON error body', async () => {
      respondWith(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = asApiError(await rejectionOf(probe))

      expect(error.status).toBe(502)
      expect(error.body).toBe('<html>Bad gateway</html>')
      expect(error.message).toBe('Shopify API error 502 during probe')
    })

    it('carries the GraphQL code of an HTTP error body', async () => {
      respondWith(
        jsonResponse(403, {
          errors: [{ message: 'Access denied', extensions: { code: 'ACCESS_DENIED' } }],
        }),
      )

      const error = asApiError(await rejectionOf(probe))

      expect(error.status).toBe(403)
      expect(error.code).toBe('ACCESS_DENIED')
      expect(error.errors[0]).toEqual({ message: 'Access denied', code: 'ACCESS_DENIED' })
    })
  })

  describe('GraphQL errors and userErrors (HTTP 200)', () => {
    it('throws GraphQL errors even when partial data came with them', async () => {
      respondWith(
        jsonResponse(200, {
          data: { product: { id: 'gid://shopify/Product/1' } },
          errors: [
            {
              message: 'Access denied for inventoryQuantity field.',
              path: ['product', 'variants', 'nodes', 0, 'inventoryQuantity'],
              extensions: {
                code: 'ACCESS_DENIED',
                requiredAccess: '`read_inventory` access scope.',
              },
            },
            { message: 'Second error' },
          ],
        }),
      )

      const error = asApiError(await rejectionOf(probe))

      expect(error.status).toBe(200)
      expect(error.code).toBe('ACCESS_DENIED')
      expect(error.message).toBe(
        'Shopify GraphQL error (ACCESS_DENIED) during probe: Access denied for inventoryQuantity field.',
      )
      expect(error.errors).toEqual([
        {
          message: 'Access denied for inventoryQuantity field.',
          code: 'ACCESS_DENIED',
          path: ['product', 'variants', 'nodes', 0, 'inventoryQuantity'],
        },
        { message: 'Second error' },
      ])
      expect(error.body).toBeUndefined()
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'commerce-platform-shopify',
        operation: 'probe',
        error: { name: 'ShopifyGraphqlError' },
        detail: 'ACCESS_DENIED',
      })
    })

    it('throws a GraphQL error without a code', async () => {
      respondWith(
        jsonResponse(200, {
          errors: [{ message: "Field 'nope' doesn't exist on type 'Product'" }],
        }),
      )

      const error = asApiError(await rejectionOf(probe))

      expect(error.code).toBeUndefined()
      expect(error.message).toBe(
        "Shopify GraphQL error during probe: Field 'nope' doesn't exist on type 'Product'",
      )
    })

    it('throws userErrors from any top-level payload', async () => {
      respondWith(
        dataResponse({
          productUpdate: {
            product: null,
            userErrors: [
              { field: ['input', 'title'], message: "Title can't be blank", code: 'BLANK' },
            ],
          },
        }),
      )

      const error = asApiError(await rejectionOf(probe))

      expect(error.code).toBe('USER_ERRORS')
      expect(error.userErrors).toEqual([
        { field: ['input', 'title'], message: "Title can't be blank", code: 'BLANK' },
      ])
      expect(error.message).toBe("Shopify rejected the input of probe: Title can't be blank")
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'ShopifyUserErrors' }, detail: 'USER_ERRORS' }),
      )
    })

    it('passes an empty userErrors list', async () => {
      respondWith(dataResponse({ productUpdate: { product: { id: '1' }, userErrors: [] } }))

      await expect(probe()).resolves.toEqual({
        productUpdate: { product: { id: '1' }, userErrors: [] },
      })
    })

    it('rejects a 200 body without data', async () => {
      respondWith(jsonResponse(200, { extensions: {} }))

      const error = asApiError(await rejectionOf(probe))
      expect(error.message).toBe('Shopify probe returned an unexpected body: data is missing')
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'ShopifyInvalidResponse' } }),
      )
    })

    it('rejects a 200 body that is not JSON', async () => {
      respondWith(new Response('<html>maintenance</html>', { status: 200 }))

      const error = asApiError(await rejectionOf(probe))
      expect(error.message).toBe(
        'Shopify probe returned an unexpected body: the body is not a JSON object',
      )
    })
  })

  describe('network failures', () => {
    it('wraps a network failure', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = asApiError(await rejectionOf(probe))

      expect(error.status).toBeUndefined()
      expect(error.cause).toBe(cause)
      expect(error.message).toMatch(/failed before a response arrived/)
      expect(error.message).toMatch(/redirect/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'ShopifyNetworkError' } }),
      )
    })

    it('reports a timeout as such', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = asApiError(await rejectionOf(probe))

      expect(error.message).toBe(
        `Shopify GraphQL request for probe timed out after ${SHOPIFY_TIMEOUT_MS} ms`,
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'ShopifyTimeout' } }),
      )
    })
  })

  describe('rate limits', () => {
    it('retries a THROTTLED answer after the wait the throttle status implies', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      // Needs 700 points, has 400, restores 100/s → 3 s.
      respondWith(throttledResponse(700, 400, 100), dataResponse({ product: null }))

      const result = probe()
      await vi.advanceTimersByTimeAsync(2_999)
      expect(mockFetch).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      await expect(result).resolves.toEqual({ product: null })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(callAt(1).query).toBe(QUERY)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('waits at least one second and at most the cap', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      respondWith(
        throttledResponse(500, 499, 1000),
        throttledResponse(1000, 0, 10),
        dataResponse({ product: null }),
      )

      const result = probe()
      await vi.advanceTimersByTimeAsync(999)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(SHOPIFY_MAX_THROTTLE_WAIT_MS - 1)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      await expect(result).resolves.toEqual({ product: null })
    })

    it(`throws THROTTLED after ${SHOPIFY_THROTTLE_RETRIES} retries`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      respondWith(throttledResponse(), throttledResponse(), throttledResponse())

      const result = rejectionOf(probe)
      await vi.advanceTimersByTimeAsync(2 * SHOPIFY_MAX_THROTTLE_WAIT_MS)
      const error = asApiError(await result)

      expect(mockFetch).toHaveBeenCalledTimes(SHOPIFY_THROTTLE_RETRIES + 1)
      expect(error.code).toBe('THROTTLED')
      expect(error.status).toBe(200)
      expect(error.errors[0]?.code).toBe('THROTTLED')
      expect(trackBondFailure).toHaveBeenCalledOnce()
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'ShopifyThrottled' }, detail: 'THROTTLED' }),
      )
    })

    it('retries an HTTP 429 after its Retry-After seconds', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      respondWith(
        jsonResponse(429, { errors: 'Exceeded 2 calls per second' }, { 'Retry-After': '2.0' }),
        dataResponse({ product: null }),
      )

      const result = probe()
      await vi.advanceTimersByTimeAsync(1_999)
      expect(mockFetch).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      await expect(result).resolves.toEqual({ product: null })
    })

    it('throws a persistent 429 with code THROTTLED', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      respondWith(
        jsonResponse(429, { errors: 'Throttled' }),
        jsonResponse(429, { errors: 'Throttled' }),
        jsonResponse(429, { errors: 'Throttled' }),
      )

      const result = rejectionOf(probe)
      await vi.advanceTimersByTimeAsync(2 * SHOPIFY_MAX_THROTTLE_WAIT_MS)
      const error = asApiError(await result)

      expect(error.status).toBe(429)
      expect(error.code).toBe('THROTTLED')
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })
  })

  it('reports no telemetry for a successful call', async () => {
    respondWith(dataResponse({ shop: { name: STORE } }))
    await probe()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })
})
