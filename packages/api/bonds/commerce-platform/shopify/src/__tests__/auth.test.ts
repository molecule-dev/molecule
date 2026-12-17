/**
 * Tests for access tokens: the static token and the client credentials grant.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { SHOPIFY_TOKEN_REFRESH_MARGIN_MS } from '../auth.js'
import { provider, ShopifyApiError, shopifyGraphql } from '../index.js'
import {
  callAt,
  customerNode,
  dataResponse,
  GRAPHQL_URL,
  jsonResponse,
  mockFetch,
  recordedCalls,
  rejectionOf,
  respondWith,
  TOKEN,
  TOKEN_URL,
  tokenResponse,
  useShopifyTestEnv,
} from './helpers.js'

const CLIENT_ID = 'client-id-0123456789abcdef'
const CLIENT_SECRET = 'shpss_client_secret_value_0123456789'

/** A trivial query for exercising authentication. */
const ping = (): Promise<Record<string, unknown>> =>
  shopifyGraphql({ operation: 'ping', query: 'query Ping { shop { currencyCode } }' })

/** Switches the environment from the static token to client credentials. */
const useClientCredentials = (): void => {
  delete process.env.SHOPIFY_ACCESS_TOKEN
  process.env.SHOPIFY_CLIENT_ID = CLIENT_ID
  process.env.SHOPIFY_CLIENT_SECRET = CLIENT_SECRET
}

describe('access tokens', () => {
  useShopifyTestEnv()

  describe('static token', () => {
    it('sends SHOPIFY_ACCESS_TOKEN without a token request', async () => {
      respondWith(dataResponse({ shop: { currencyCode: 'USD' } }))

      await ping()

      expect(recordedCalls()).toHaveLength(1)
      expect(callAt(0).url).toBe(GRAPHQL_URL)
      expect(callAt(0).headers.get('x-shopify-access-token')).toBe(TOKEN)
    })

    it('wins over client credentials when both are set', async () => {
      process.env.SHOPIFY_CLIENT_ID = CLIENT_ID
      process.env.SHOPIFY_CLIENT_SECRET = CLIENT_SECRET
      respondWith(dataResponse({ shop: { currencyCode: 'USD' } }))

      await ping()

      expect(recordedCalls().map((call) => call.url)).toEqual([GRAPHQL_URL])
      expect(callAt(0).headers.get('x-shopify-access-token')).toBe(TOKEN)
    })

    it('is not refreshed on a 401: the 401 is thrown', async () => {
      respondWith(jsonResponse(401, { errors: '[API] Invalid API key or access token' }))

      const error = await rejectionOf(ping)

      expect(error).toBeInstanceOf(ShopifyApiError)
      expect((error as ShopifyApiError).status).toBe(401)
      expect(mockFetch).toHaveBeenCalledOnce()
    })
  })

  describe('missing credentials', () => {
    it('names SHOPIFY_ACCESS_TOKEN (whose description explains both options) when nothing is set', async () => {
      delete process.env.SHOPIFY_ACCESS_TOKEN

      const error = (await rejectionOf(ping)) as Error & { statusCode?: number; errorKey?: string }

      expect(error.statusCode).toBe(503)
      expect(error.errorKey).toBe('config.notConfigured')
      expect(error.message).toContain('SHOPIFY_ACCESS_TOKEN is not set')
      expect(error.message).toContain('SHOPIFY_CLIENT_ID')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('names the missing half of the client credentials', async () => {
      useClientCredentials()
      delete process.env.SHOPIFY_CLIENT_SECRET
      await expect(ping()).rejects.toThrow(/SHOPIFY_CLIENT_SECRET is not set/)

      process.env.SHOPIFY_CLIENT_SECRET = CLIENT_SECRET
      delete process.env.SHOPIFY_CLIENT_ID
      await expect(ping()).rejects.toThrow(/SHOPIFY_CLIENT_ID is not set/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats a whitespace-only token as unset', async () => {
      process.env.SHOPIFY_ACCESS_TOKEN = '   '
      await expect(ping()).rejects.toThrow(/SHOPIFY_ACCESS_TOKEN is not set/)
    })
  })

  describe('client credentials grant', () => {
    it('exchanges the credentials with a form-encoded POST, then uses the token', async () => {
      useClientCredentials()
      respondWith(tokenResponse('fetched-token-1'), dataResponse({ shop: { currencyCode: 'USD' } }))

      await ping()

      const tokenCall = callAt(0)
      expect(tokenCall.url).toBe(TOKEN_URL)
      expect(tokenCall.method).toBe('POST')
      expect(tokenCall.init.redirect).toBe('error')
      expect(tokenCall.init.signal).toBeInstanceOf(AbortSignal)
      expect(tokenCall.headers.get('content-type')).toBe('application/x-www-form-urlencoded')
      expect(Object.fromEntries(new URLSearchParams(tokenCall.rawBody))).toEqual({
        grant_type: 'client_credentials',
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
      })
      expect(callAt(1).url).toBe(GRAPHQL_URL)
      expect(callAt(1).headers.get('x-shopify-access-token')).toBe('fetched-token-1')
    })

    it('reuses the cached token until five minutes before it expires', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-17T12:00:00Z'))
      useClientCredentials()
      respondWith(
        tokenResponse('token-a', 3600),
        dataResponse({ shop: {} }),
        dataResponse({ shop: {} }),
        tokenResponse('token-b', 3600),
        dataResponse({ shop: {} }),
      )

      await ping()
      vi.setSystemTime(Date.now() + 3600_000 - SHOPIFY_TOKEN_REFRESH_MARGIN_MS - 1_000)
      await ping()
      vi.setSystemTime(Date.now() + 2_000)
      await ping()

      expect(recordedCalls().map((call) => call.url)).toEqual([
        TOKEN_URL,
        GRAPHQL_URL,
        GRAPHQL_URL,
        TOKEN_URL,
        GRAPHQL_URL,
      ])
      expect(callAt(2).headers.get('x-shopify-access-token')).toBe('token-a')
      expect(callAt(4).headers.get('x-shopify-access-token')).toBe('token-b')
    })

    it('shares one token request between concurrent calls', async () => {
      useClientCredentials()
      let release: (response: Response) => void = () => undefined
      mockFetch.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve
          }),
      )
      respondWith(
        dataResponse({ shop: {} }),
        dataResponse({ shop: {} }),
        dataResponse({ shop: {} }),
      )

      const calls = Promise.all([ping(), ping(), ping()])
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledOnce())
      release(tokenResponse('shared-token'))
      await calls

      const urls = recordedCalls().map((call) => call.url)
      expect(urls.filter((url) => url === TOKEN_URL)).toHaveLength(1)
      expect(urls.filter((url) => url === GRAPHQL_URL)).toHaveLength(3)
      for (const call of recordedCalls().slice(1)) {
        expect(call.headers.get('x-shopify-access-token')).toBe('shared-token')
      }
    })

    it('fetches a new token when the client secret is rotated', async () => {
      useClientCredentials()
      respondWith(
        tokenResponse('old-secret-token'),
        dataResponse({ shop: {} }),
        tokenResponse('new-secret-token'),
        dataResponse({ shop: {} }),
      )

      await ping()
      process.env.SHOPIFY_CLIENT_SECRET = 'shpss_rotated_secret'
      await ping()

      expect(callAt(3).headers.get('x-shopify-access-token')).toBe('new-secret-token')
    })

    it('replaces a token Shopify rejects with 401 once, then succeeds', async () => {
      useClientCredentials()
      respondWith(
        tokenResponse('revoked-token'),
        jsonResponse(401, { errors: '[API] Invalid API key or access token' }),
        tokenResponse('fresh-token'),
        dataResponse({ customer: customerNode() }),
      )

      await expect(provider.getCustomer('7')).resolves.toMatchObject({
        id: 'gid://shopify/Customer/7',
      })

      expect(recordedCalls().map((call) => call.url)).toEqual([
        TOKEN_URL,
        GRAPHQL_URL,
        TOKEN_URL,
        GRAPHQL_URL,
      ])
      expect(callAt(3).headers.get('x-shopify-access-token')).toBe('fresh-token')
    })

    it('throws the second 401 instead of looping', async () => {
      useClientCredentials()
      respondWith(
        tokenResponse('token-1'),
        jsonResponse(401, { errors: 'Invalid' }),
        tokenResponse('token-2'),
        jsonResponse(401, { errors: 'Invalid' }),
      )

      const error = await rejectionOf(ping)

      expect(error).toBeInstanceOf(ShopifyApiError)
      expect((error as ShopifyApiError).status).toBe(401)
      expect(mockFetch).toHaveBeenCalledTimes(4)
    })

    it("throws Shopify's OAuth error with its code, never the secret", async () => {
      useClientCredentials()
      respondWith(
        jsonResponse(400, {
          error: 'shop_not_permitted',
          error_description: 'Client credentials cannot be performed on this shop.',
        }),
      )

      const error = (await rejectionOf(ping)) as ShopifyApiError

      expect(error).toBeInstanceOf(ShopifyApiError)
      expect(error.status).toBe(400)
      expect(error.code).toBe('shop_not_permitted')
      expect(error.operation).toBe('ping')
      expect(error.requestId).toBe('req-123')
      expect(error.message).toContain('Client credentials cannot be performed on this shop.')
      expect(error.message).toContain('same Shopify organization')
      expect(error.message).not.toContain(CLIENT_SECRET)
      expect('statusCode' in error).toBe(false)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'commerce-platform-shopify',
        operation: 'ping',
        error: { name: 'ShopifyTokenHttp400' },
        detail: 'shop_not_permitted',
      })
    })

    it('does not cache a failed token request', async () => {
      useClientCredentials()
      respondWith(
        jsonResponse(500, { error: 'server_error' }),
        tokenResponse('second-try'),
        dataResponse({ shop: {} }),
      )

      await expect(ping()).rejects.toBeInstanceOf(ShopifyApiError)
      await ping()

      expect(callAt(2).headers.get('x-shopify-access-token')).toBe('second-try')
    })

    it('rejects a token response without an access_token', async () => {
      useClientCredentials()
      respondWith(jsonResponse(200, { scope: 'read_products' }))

      const error = (await rejectionOf(ping)) as ShopifyApiError

      expect(error).toBeInstanceOf(ShopifyApiError)
      expect(error.message).toMatch(/no access_token/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'ShopifyInvalidResponse' } }),
      )
    })

    it('assumes a one-hour lifetime when the response gives none', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-17T12:00:00Z'))
      useClientCredentials()
      respondWith(
        jsonResponse(200, { access_token: 'no-expiry' }),
        dataResponse({ shop: {} }),
        dataResponse({ shop: {} }),
        tokenResponse('after-hour'),
        dataResponse({ shop: {} }),
      )

      await ping()
      vi.setSystemTime(Date.now() + 3600_000 - SHOPIFY_TOKEN_REFRESH_MARGIN_MS - 1_000)
      await ping()
      vi.setSystemTime(Date.now() + 2_000)
      await ping()

      expect(callAt(2).headers.get('x-shopify-access-token')).toBe('no-expiry')
      expect(callAt(4).headers.get('x-shopify-access-token')).toBe('after-hour')
    })
  })
})
