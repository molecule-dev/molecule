/**
 * Tests for the HTTP client: the request it sends, missing records, error
 * mapping and telemetry, and rate-limit retries.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { WOOCOMMERCE_TIMEOUT_MS, wooGet, wooGetOrNull } from '../client.js'
import { WooCommerceApiError } from '../errors.js'
import {
  API,
  BASIC,
  callTo,
  invalidIdResponse,
  jsonResponse,
  KEY,
  mockFetch,
  recordedCalls,
  rejectionOf,
  respondWith,
  SECRET,
  useWooTestEnv,
} from './helpers.js'

/**
 * Asserts a value is a WooCommerceApiError that is NOT tagged for the API
 * middleware and does not leak the credentials.
 * @param error - The thrown value.
 * @returns The error.
 */
const expectApiError = (error: unknown): WooCommerceApiError => {
  expect(error).toBeInstanceOf(WooCommerceApiError)
  const apiError = error as WooCommerceApiError & { statusCode?: unknown; errorKey?: unknown }
  expect(apiError.statusCode).toBeUndefined()
  expect(apiError.errorKey).toBeUndefined()
  for (const secret of [KEY, SECRET, BASIC]) {
    expect(apiError.message).not.toContain(secret)
    expect(JSON.stringify(apiError.body ?? null)).not.toContain(secret)
  }
  return apiError
}

describe('wooGetOrNull', () => {
  useWooTestEnv()

  it('sends a Basic-authenticated GET that refuses redirects and times out', async () => {
    respondWith(jsonResponse(200, { id: 1 }))
    const result = await wooGetOrNull({
      operation: 'getProduct',
      path: '/products/1',
      params: new URLSearchParams({ page: '2', search: 'blue tee' }),
    })
    expect(result?.data).toEqual({ id: 1 })

    expect(recordedCalls()).toHaveLength(1)
    const call = callTo('/products/1')
    expect(call.url.toString()).toBe(`${API}/products/1?page=2&search=blue+tee`)
    expect(call.method).toBe('GET')
    expect(call.headers.get('authorization')).toBe(BASIC)
    expect(call.headers.get('accept')).toBe('application/json')
    expect(call.init.redirect).toBe('error')
    expect(call.init.signal).toBeInstanceOf(AbortSignal)
    expect(call.init.body).toBeUndefined()
  })

  it('returns the response headers for paging', async () => {
    respondWith(jsonResponse(200, [], { 'X-WP-TotalPages': '3' }))
    const result = await wooGetOrNull({ operation: 'listProducts', path: '/products' })
    expect(result?.headers.get('x-wp-totalpages')).toBe('3')
  })

  it.each([
    'woocommerce_rest_product_invalid_id',
    'woocommerce_rest_shop_order_invalid_id',
    'woocommerce_rest_invalid_id',
  ])('resolves null for a 404 %s (no record has the id)', async (code) => {
    respondWith(invalidIdResponse(code))
    await expect(wooGetOrNull({ operation: 'getOrder', path: '/orders/9' })).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws for a 404 without an invalid-id code (no REST route: wrong URL or WooCommerce inactive)', async () => {
    respondWith(
      jsonResponse(404, {
        code: 'rest_no_route',
        message: 'No route was found matching the URL and request method.',
        data: { status: 404 },
      }),
    )
    const error = expectApiError(
      await rejectionOf(() => wooGetOrNull({ operation: 'getOrder', path: '/orders/9' })),
    )
    expect(error.status).toBe(404)
    expect(error.code).toBe('rest_no_route')
    expect(error.operation).toBe('getOrder')
    expect(error.message).toContain('check WOOCOMMERCE_URL')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'commerce-platform-woocommerce',
      operation: 'getOrder',
      error: { name: 'WooCommerceHttp404' },
      detail: 'rest_no_route',
    })
  })

  it('throws for a 404 HTML page', async () => {
    respondWith(new Response('<html>Not Found</html>', { status: 404 }))
    const error = expectApiError(
      await rejectionOf(() => wooGetOrNull({ operation: 'getProduct', path: '/products/1' })),
    )
    expect(error.code).toBeUndefined()
    expect(error.body).toBe('<html>Not Found</html>')
  })

  it('names the credential checks on a 401 and keeps WordPress message and code', async () => {
    respondWith(
      jsonResponse(401, {
        code: 'woocommerce_rest_cannot_view',
        message: 'Sorry, you cannot list resources.',
        data: { status: 401 },
      }),
    )
    const error = expectApiError(
      await rejectionOf(() => wooGetOrNull({ operation: 'listOrders', path: '/orders' })),
    )
    expect(error.status).toBe(401)
    expect(error.code).toBe('woocommerce_rest_cannot_view')
    expect(error.message).toContain('Sorry, you cannot list resources.')
    expect(error.message).toContain('WOOCOMMERCE_CONSUMER_KEY')
    expect(error.message).toContain('Authorization header')
  })

  it('keeps the start of a non-JSON error body', async () => {
    respondWith(new Response('x'.repeat(2000), { status: 500 }))
    const error = expectApiError(
      await rejectionOf(() => wooGetOrNull({ operation: 'listOrders', path: '/orders' })),
    )
    expect(error.status).toBe(500)
    expect(error.body).toBe('x'.repeat(500))
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'commerce-platform-woocommerce',
      operation: 'listOrders',
      error: { name: 'WooCommerceHttp500' },
    })
  })

  it('throws for a 200 that is not JSON (a plugin answering /wp-json with a page)', async () => {
    respondWith(new Response('<!doctype html><title>Maintenance</title>', { status: 200 }))
    const error = expectApiError(
      await rejectionOf(() => wooGetOrNull({ operation: 'listProducts', path: '/products' })),
    )
    expect(error.status).toBe(200)
    expect(error.message).toContain('without a JSON body')
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'WooCommerceInvalidResponse' } }),
    )
  })

  it('throws a network failure (or refused redirect) with its cause and the redirect hint', async () => {
    const cause = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(cause)
    const error = expectApiError(
      await rejectionOf(() => wooGetOrNull({ operation: 'getCustomer', path: '/customers/1' })),
    )
    expect(error.status).toBeUndefined()
    expect(error.cause).toBe(cause)
    expect(error.message).toContain('redirect')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'commerce-platform-woocommerce',
      operation: 'getCustomer',
      error: { name: 'WooCommerceNetworkError' },
    })
  })

  it('throws a timeout as WooCommerceTimeout', async () => {
    mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
    const error = expectApiError(
      await rejectionOf(() => wooGetOrNull({ operation: 'getOrder', path: '/orders/1' })),
    )
    expect(error.message).toContain(`${WOOCOMMERCE_TIMEOUT_MS} ms`)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'WooCommerceTimeout' } }),
    )
  })

  describe('rate limits', () => {
    it('retries a 429 after its Retry-After and returns the answer', async () => {
      respondWith(
        jsonResponse(429, { code: 'rate_limited' }, { 'Retry-After': '0' }),
        jsonResponse(200, { id: 1 }),
      )
      const result = await wooGetOrNull({ operation: 'getProduct', path: '/products/1' })
      expect(result?.data).toEqual({ id: 1 })
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('waits one second when a 503 names no Retry-After', async () => {
      vi.useFakeTimers()
      respondWith(new Response('busy', { status: 503 }), jsonResponse(200, { id: 1 }))
      const pending = wooGetOrNull({ operation: 'getProduct', path: '/products/1' })
      await vi.advanceTimersByTimeAsync(999)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toMatchObject({ data: { id: 1 } })
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('reads an HTTP-date Retry-After', async () => {
      vi.useFakeTimers({ now: new Date('2026-12-17T15:00:00Z') })
      respondWith(
        jsonResponse(429, {}, { 'Retry-After': 'Thu, 17 Dec 2026 15:00:03 GMT' }),
        jsonResponse(200, []),
      )
      const pending = wooGetOrNull({ operation: 'listOrders', path: '/orders' })
      await vi.advanceTimersByTimeAsync(2999)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toMatchObject({ data: [] })
    })

    it('throws after two retries', async () => {
      for (let i = 0; i < 3; i += 1) {
        respondWith(jsonResponse(429, { code: 'too_many' }, { 'Retry-After': '0' }))
      }
      const error = expectApiError(
        await rejectionOf(() => wooGetOrNull({ operation: 'listOrders', path: '/orders' })),
      )
      expect(error.status).toBe(429)
      expect(error.code).toBe('too_many')
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('throws at once when Retry-After is longer than the longest honored wait', async () => {
      respondWith(new Response('maintenance', { status: 503, headers: { 'Retry-After': '600' } }))
      const error = expectApiError(
        await rejectionOf(() => wooGetOrNull({ operation: 'listOrders', path: '/orders' })),
      )
      expect(error.status).toBe(503)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('never retries another status', async () => {
      respondWith(jsonResponse(500, { code: 'internal_server_error' }))
      await rejectionOf(() => wooGetOrNull({ operation: 'listOrders', path: '/orders' }))
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })
})

describe('wooGet', () => {
  useWooTestEnv()

  it('returns the answer', async () => {
    respondWith(jsonResponse(200, [{ id: 1 }]))
    await expect(wooGet({ operation: 'listProducts', path: '/products' })).resolves.toMatchObject({
      data: [{ id: 1 }],
    })
  })

  it('throws where wooGetOrNull would resolve null', async () => {
    respondWith(invalidIdResponse())
    const error = expectApiError(
      await rejectionOf(() => wooGet({ operation: 'listProducts', path: '/products' })),
    )
    expect(error.status).toBe(404)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'WooCommerceHttp404' } }),
    )
  })
})
