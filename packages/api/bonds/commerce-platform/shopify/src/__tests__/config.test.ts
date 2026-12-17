/**
 * Tests for configuration validation: the store domain, API version and base URL.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { resolveEndpoints, SHOPIFY_DEFAULT_API_VERSION, validateStoreDomain } from '../config.js'
import { provider } from '../index.js'
import { mockFetch, rejectionOf, STORE, useShopifyTestEnv } from './helpers.js'

/**
 * Asserts a value is the tagged config error for a key, and that its message
 * does not echo the rejected value.
 * @param error - The thrown value.
 * @param key - The key the message must name.
 * @param value - The rejected value, which must not appear in the message.
 */
const expectConfigError = (error: unknown, key: string, value?: string): void => {
  expect(error).toBeInstanceOf(Error)
  const tagged = error as Error & { statusCode?: unknown; errorKey?: unknown }
  expect(tagged.statusCode).toBe(503)
  expect(tagged.errorKey).toBe('config.notConfigured')
  expect(tagged.message).toContain(key)
  if (value) expect(tagged.message).not.toContain(value)
}

describe('validateStoreDomain', () => {
  it('accepts a myshopify.com hostname', () => {
    expect(validateStoreDomain('my-store.myshopify.com')).toBe('my-store.myshopify.com')
    expect(validateStoreDomain('a.myshopify.com')).toBe('a.myshopify.com')
    expect(validateStoreDomain('store-2024.myshopify.com')).toBe('store-2024.myshopify.com')
  })

  it('ignores surrounding whitespace and letter case', () => {
    expect(validateStoreDomain('  My-Store.MyShopify.com\n')).toBe('my-store.myshopify.com')
  })

  it('throws the config-missing error when the domain is unset or blank', () => {
    expectConfigError(
      rejectionOfSync(() => validateStoreDomain(undefined)),
      'SHOPIFY_STORE_DOMAIN',
    )
    expectConfigError(
      rejectionOfSync(() => validateStoreDomain('   ')),
      'SHOPIFY_STORE_DOMAIN',
    )
  })

  it.each([
    ['a scheme', 'https://my-store.myshopify.com'],
    ['a trailing slash', 'my-store.myshopify.com/'],
    ['a path', 'my-store.myshopify.com/admin'],
    ['path traversal', 'my-store.myshopify.com/../evil.example'],
    ['a dot-dot label', '..myshopify.com'],
    ['a port', 'my-store.myshopify.com:443'],
    ['credentials', 'user@my-store.myshopify.com'],
    ['a custom domain', 'shop.example.com'],
    ['a look-alike suffix', 'my-store.myshopify.com.evil.example'],
    ['a nested subdomain', 'a.b.myshopify.com'],
    ['a bare store handle', 'acme-store'],
    ['a leading hyphen', '-acme.myshopify.com'],
    ['a trailing hyphen', 'store-.myshopify.com'],
    ['an underscore', 'my_store.myshopify.com'],
    ['a query', 'my-store.myshopify.com?x=1'],
    ['an encoded slash', 'my-store.myshopify.com%2F..'],
    ['inner whitespace', 'my store.myshopify.com'],
    ['a backslash', 'my-store.myshopify.com\\evil'],
  ])('rejects %s without echoing the value', (_label, value) => {
    const error = rejectionOfSync(() => validateStoreDomain(value))
    expectConfigError(error, 'SHOPIFY_STORE_DOMAIN', value)
    expect((error as Error).message).toContain('my-store.myshopify.com')
  })

  it('rejects a label longer than 63 characters', () => {
    const value = `${'a'.repeat(64)}.myshopify.com`
    expectConfigError(
      rejectionOfSync(() => validateStoreDomain(value)),
      'SHOPIFY_STORE_DOMAIN',
    )
    expect(validateStoreDomain(`${'a'.repeat(63)}.myshopify.com`)).toBe(
      `${'a'.repeat(63)}.myshopify.com`,
    )
  })
})

describe('resolveEndpoints', () => {
  useShopifyTestEnv()

  it('builds the GraphQL and token URLs from the store and the default version', () => {
    expect(SHOPIFY_DEFAULT_API_VERSION).toBe('2025-04')
    expect(resolveEndpoints()).toEqual({
      storeDomain: STORE,
      origin: `https://${STORE}`,
      apiVersion: '2025-04',
      graphqlUrl: `https://${STORE}/admin/api/2025-04/graphql.json`,
      tokenUrl: `https://${STORE}/admin/oauth/access_token`,
    })
  })

  it('uses SHOPIFY_API_VERSION when set', () => {
    process.env.SHOPIFY_API_VERSION = '2026-10'
    expect(resolveEndpoints().graphqlUrl).toBe(`https://${STORE}/admin/api/2026-10/graphql.json`)
    process.env.SHOPIFY_API_VERSION = 'unstable'
    expect(resolveEndpoints().graphqlUrl).toBe(`https://${STORE}/admin/api/unstable/graphql.json`)
  })

  it.each(['2026-13', '202610', '2026-10/../../x', 'latest', '2026-10?x=1', '../2026-10'])(
    'rejects SHOPIFY_API_VERSION %j',
    (value) => {
      process.env.SHOPIFY_API_VERSION = value
      expectConfigError(rejectionOfSync(resolveEndpoints), 'SHOPIFY_API_VERSION', value)
    },
  )

  it('replaces the origin with SHOPIFY_BASE_URL, keeping a path prefix and trimming slashes', () => {
    process.env.SHOPIFY_BASE_URL = 'https://egress.example.com/shopify//'
    expect(resolveEndpoints()).toMatchObject({
      origin: 'https://egress.example.com/shopify',
      graphqlUrl: 'https://egress.example.com/shopify/admin/api/2025-04/graphql.json',
      tokenUrl: 'https://egress.example.com/shopify/admin/oauth/access_token',
    })
  })

  it.each(['http://localhost:4010', 'http://127.0.0.1:4010/', 'http://[::1]:4010'])(
    'allows a plain-http loopback test double (%s)',
    (value) => {
      process.env.SHOPIFY_BASE_URL = value
      expect(resolveEndpoints().graphqlUrl).toMatch(
        /^http:\/\/.+\/admin\/api\/2025-04\/graphql\.json$/,
      )
    },
  )

  it.each([
    ['plain http to a remote host', 'http://egress.example.com'],
    ['credentials', 'https://' + 'user:secret-pass' + '@egress.example.com'],
    ['a query', 'https://egress.example.com?token=1'],
    ['a fragment', 'https://egress.example.com#x'],
    ['a relative path', '/shopify'],
    ['another scheme', 'ftp://egress.example.com'],
    ['garbage', 'not a url'],
  ])('rejects SHOPIFY_BASE_URL with %s', (_label, value) => {
    process.env.SHOPIFY_BASE_URL = value
    expectConfigError(rejectionOfSync(resolveEndpoints), 'SHOPIFY_BASE_URL', value)
  })

  it('still requires a valid store domain when SHOPIFY_BASE_URL is set', () => {
    process.env.SHOPIFY_BASE_URL = 'http://localhost:4010'
    delete process.env.SHOPIFY_STORE_DOMAIN
    expectConfigError(rejectionOfSync(resolveEndpoints), 'SHOPIFY_STORE_DOMAIN')
  })

  it('fails a provider call before any request when the domain is invalid', async () => {
    process.env.SHOPIFY_STORE_DOMAIN = 'https://my-store.myshopify.com/'
    const error = await rejectionOf(() => provider.listProducts())
    expectConfigError(error, 'SHOPIFY_STORE_DOMAIN')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reads the environment on each call, not at import time', () => {
    expect(resolveEndpoints().storeDomain).toBe(STORE)
    process.env.SHOPIFY_STORE_DOMAIN = 'other-store.myshopify.com'
    expect(resolveEndpoints().storeDomain).toBe('other-store.myshopify.com')
  })
})

/**
 * Runs a synchronous call that must throw and returns what it threw.
 * @param run - The call expected to throw.
 * @returns The thrown value.
 */
function rejectionOfSync(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw, but it returned')
}
