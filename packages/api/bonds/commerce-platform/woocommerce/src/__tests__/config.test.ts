/**
 * Tests for configuration validation: the site URL, the API root override
 * and the consumer key pair.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { isLoopbackHost, resolveConfig, validateStoreUrl } from '../config.js'
import { provider } from '../index.js'
import { API, BASIC, mockFetch, rejectionOf, useWooTestEnv } from './helpers.js'

/**
 * Runs a synchronous call that must throw and returns what it threw.
 * @param run - The call.
 * @returns The thrown value.
 */
const thrownBy = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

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

describe('validateStoreUrl', () => {
  it('accepts an https site address and drops trailing slashes', () => {
    expect(validateStoreUrl('https://shop.example.com')).toBe('https://shop.example.com')
    expect(validateStoreUrl(' https://shop.example.com/// ')).toBe('https://shop.example.com')
  })

  it('keeps a subdirectory WordPress is installed in', () => {
    expect(validateStoreUrl('https://example.com/store/')).toBe('https://example.com/store')
  })

  it('allows plain http only for a loopback host', () => {
    expect(validateStoreUrl('http://localhost:8080')).toBe('http://localhost:8080')
    expect(validateStoreUrl('http://127.0.0.1/wp')).toBe('http://127.0.0.1/wp')
    expect(validateStoreUrl('http://[::1]:8888')).toBe('http://[::1]:8888')
  })

  it('throws the config-missing error when the URL is unset or blank', () => {
    expectConfigError(
      thrownBy(() => validateStoreUrl(undefined)),
      'WOOCOMMERCE_URL',
    )
    expectConfigError(
      thrownBy(() => validateStoreUrl('  ')),
      'WOOCOMMERCE_URL',
    )
  })

  it.each([
    ['plain http to a public host (cleartext credentials)', 'http://shop.example.com'],
    ['plain http to a look-alike loopback name', 'http://localhost.evil.example'],
    ['no scheme', 'my-woo-store.example.org'],
    ['another scheme', 'ftp://shop.example.com'],
    ['credentials', 'https://' + 'user:pass' + '@shop.example.com'],
    ['a query', 'https://shop.example.com/?consumer_key=ck_x'],
    ['a fragment', 'https://shop.example.com/#x'],
  ])('rejects %s without echoing the value', (_label, value) => {
    expectConfigError(
      thrownBy(() => validateStoreUrl(value)),
      'WOOCOMMERCE_URL',
      value,
    )
  })

  it.each([
    ['the API root', 'https://shop.example.com/wp-json/wc/v3'],
    ['the REST prefix', 'https://shop.example.com/wp-json'],
    ['an admin page', 'https://shop.example.com/wp-admin/'],
  ])('rejects %s and says to use the site address', (_label, value) => {
    const error = thrownBy(() => validateStoreUrl(value))
    expectConfigError(error, 'WOOCOMMERCE_URL', value)
    expect((error as Error).message).toContain('/wp-json/wc/v3 itself')
  })
})

describe('isLoopbackHost', () => {
  it('recognizes only the local machine', () => {
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('127.10.20.30')).toBe(true)
    expect(isLoopbackHost('[::1]')).toBe(true)
    expect(isLoopbackHost('shop.example.com')).toBe(false)
    expect(isLoopbackHost('128.0.0.1')).toBe(false)
    expect(isLoopbackHost('localhost.example.com')).toBe(false)
  })
})

describe('resolveConfig', () => {
  useWooTestEnv()

  it('builds the v3 API root and the Basic authorization header', () => {
    expect(resolveConfig()).toEqual({
      apiRoot: API,
      authorization: BASIC,
      consumerKey: 'ck_' + '1111111111111111111111111111111111111111',
    })
  })

  it('trims the credentials', () => {
    process.env.WOOCOMMERCE_CONSUMER_KEY = ' ck_' + '1111111111111111111111111111111111111111\n'
    process.env.WOOCOMMERCE_CONSUMER_SECRET = ' cs_' + '2222222222222222222222222222222222222222 '
    expect(resolveConfig().authorization).toBe(BASIC)
  })

  it('reads the environment on each call', () => {
    expect(resolveConfig().apiRoot).toBe(API)
    process.env.WOOCOMMERCE_URL = 'https://other.example.com'
    expect(resolveConfig().apiRoot).toBe('https://other.example.com/wp-json/wc/v3')
  })

  it('replaces the whole API root with WOOCOMMERCE_BASE_URL', () => {
    process.env.WOOCOMMERCE_BASE_URL = 'https://proxy.example.com/woo/v3/'
    expect(resolveConfig().apiRoot).toBe('https://proxy.example.com/woo/v3')
    process.env.WOOCOMMERCE_BASE_URL = 'http://localhost:4010'
    expect(resolveConfig().apiRoot).toBe('http://localhost:4010')
  })

  it('refuses a cleartext or credentialed WOOCOMMERCE_BASE_URL', () => {
    for (const value of [
      'http://proxy.example.com',
      'https://' + 'u:p' + '@proxy.example.com',
      'proxy',
    ]) {
      process.env.WOOCOMMERCE_BASE_URL = value
      expectConfigError(thrownBy(resolveConfig), 'WOOCOMMERCE_BASE_URL', value)
    }
  })

  it('still requires WOOCOMMERCE_URL when WOOCOMMERCE_BASE_URL is set', () => {
    process.env.WOOCOMMERCE_BASE_URL = 'https://proxy.example.com'
    delete process.env.WOOCOMMERCE_URL
    expectConfigError(thrownBy(resolveConfig), 'WOOCOMMERCE_URL')
  })

  it.each(['WOOCOMMERCE_CONSUMER_KEY', 'WOOCOMMERCE_CONSUMER_SECRET'])(
    'throws the config-missing error naming %s when it is unset or blank',
    (key) => {
      delete process.env[key]
      expectConfigError(thrownBy(resolveConfig), key)
      process.env[key] = '   '
      expectConfigError(thrownBy(resolveConfig), key)
    },
  )

  it('the missing-key error carries the registered description and setup URL', () => {
    delete process.env.WOOCOMMERCE_CONSUMER_KEY
    const message = (thrownBy(resolveConfig) as Error).message
    expect(message).toContain('WooCommerce → Settings → Advanced → REST API')
    expect(message).toContain('https://woocommerce.com/document/woocommerce-rest-api/')
  })

  it('names swapped key and secret without echoing either', () => {
    process.env.WOOCOMMERCE_CONSUMER_KEY = 'cs_' + '2222222222222222222222222222222222222222'
    process.env.WOOCOMMERCE_CONSUMER_SECRET = 'ck_' + '1111111111111111111111111111111111111111'
    const error = thrownBy(resolveConfig)
    expectConfigError(error, 'WOOCOMMERCE_CONSUMER_KEY', 'cs_2222')
    expect((error as Error).message).toContain('swap them')
    expect((error as Error).message).not.toContain('ck_1111')
  })

  it('refuses a key with a colon (it would split the Basic credentials)', () => {
    process.env.WOOCOMMERCE_CONSUMER_KEY = 'ck_1:cs_2'
    expectConfigError(thrownBy(resolveConfig), 'WOOCOMMERCE_CONSUMER_KEY', 'ck_1:cs_2')
  })
})

describe('the provider with bad configuration', () => {
  useWooTestEnv()

  it('rejects every method before any request is sent', async () => {
    process.env.WOOCOMMERCE_URL = 'http://shop.example.com'
    for (const run of [
      () => provider.listProducts(),
      () => provider.getProduct('1'),
      () => provider.listOrders(),
      () => provider.getOrder('1'),
      () => provider.getCustomer('1'),
    ]) {
      expectConfigError(await rejectionOf(run), 'WOOCOMMERCE_URL', 'http://shop.example.com')
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
