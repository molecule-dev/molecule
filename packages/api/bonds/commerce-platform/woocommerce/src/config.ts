/**
 * WooCommerce configuration — read from the environment on EVERY call (never
 * at import time) and validated before anything is sent.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so a
// "not configured" error carries the secret's description and setup URL.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The REST API path appended to `WOOCOMMERCE_URL`. */
export const WOOCOMMERCE_API_PATH = '/wp-json/wc/v3'

/** The capability named in "not configured" errors. */
const CAPABILITY = 'WooCommerce commerce'

/** An IPv4 loopback address (127.0.0.0/8), as the URL parser normalizes it. */
const IPV4_LOOPBACK = /^127(?:\.\d{1,3}){3}$/

/** The resolved, validated configuration for one call. */
export interface WooCommerceConfig {
  /** The REST API root without a trailing slash, e.g. `https://shop.example.com/wp-json/wc/v3`. */
  apiRoot: string
  /** The `Authorization` header value (HTTP Basic with the consumer key and secret). */
  authorization: string
  /** The consumer key (for cache keys — never sent anywhere but the header). */
  consumerKey: string
}

/**
 * Builds the tagged error for a configuration value that is set but
 * unusable. Tagged like `configNotConfiguredError` (503 +
 * `config.notConfigured`) because the integration cannot work until the
 * value is fixed. The message names the key and the rule — never the value,
 * which can carry credentials.
 * @param key - The misconfigured environment variable.
 * @param rule - What a valid value looks like.
 * @returns The tagged error.
 */
export const invalidConfigError = (
  key: string,
  rule: string,
): Error & { statusCode: number; errorKey: string } =>
  Object.assign(new Error(`${key} is invalid — ${CAPABILITY} is disabled. ${rule}`), {
    statusCode: 503,
    errorKey: 'config.notConfigured',
  })

/**
 * Whether a URL hostname is the local machine (`localhost`, `127.x.x.x`, `[::1]`).
 * @param hostname - The parsed URL's hostname.
 * @returns `true` for a loopback host.
 */
export const isLoopbackHost = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '[::1]' || IPV4_LOOPBACK.test(hostname)

/**
 * Validates an absolute URL the consumer key and secret will be sent to:
 * `https:` (plain `http:` only for a loopback host, so the Basic credentials
 * never cross a network in cleartext), with no `user:password@`, query or
 * fragment.
 * @param key - The environment variable, for the error.
 * @param value - The raw value.
 * @param example - A valid example, for the error.
 * @returns The parsed URL.
 * @throws {Error} A tagged config error when the value is not such a URL.
 */
const validateUrl = (key: string, value: string, example: string): URL => {
  const trimmed = value.trim()
  const url = URL.canParse(trimmed) ? new URL(trimmed) : undefined
  const loopbackHttp = url?.protocol === 'http:' && isLoopbackHost(url.hostname)
  if (
    !url ||
    (url.protocol !== 'https:' && !loopbackHttp) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw invalidConfigError(
      key,
      `Set it to an absolute https:// URL such as ${example} (http:// only for localhost — the ` +
        'API keys travel in every request) with no user:password@, ?query or #fragment.',
    )
  }
  return url
}

/**
 * Joins a URL's origin and path, without trailing slashes.
 * @param url - The parsed URL.
 * @returns The URL text.
 */
const withoutTrailingSlash = (url: URL): string =>
  `${url.origin}${url.pathname}`.replace(/\/+$/, '')

/**
 * Validates `WOOCOMMERCE_URL`: the site address, never the API root or an
 * admin page.
 * @param value - The raw environment value.
 * @returns The site URL without a trailing slash.
 * @throws {Error} A tagged config error when it is missing or not a site address.
 */
export const validateStoreUrl = (value: string | undefined): string => {
  if (!value?.trim()) throw configNotConfiguredError('WOOCOMMERCE_URL', CAPABILITY)
  const url = validateUrl('WOOCOMMERCE_URL', value, 'https://shop.example.com')
  if (/\/(?:wp-json|wp-admin)(?:\/|$)/i.test(url.pathname)) {
    throw invalidConfigError(
      'WOOCOMMERCE_URL',
      "Set it to the site's address only, e.g. https://shop.example.com — without /wp-json or " +
        '/wp-admin (the bond appends /wp-json/wc/v3 itself; set WOOCOMMERCE_BASE_URL to replace the whole API root).',
    )
  }
  return withoutTrailingSlash(url)
}

/**
 * Reads a required credential.
 * @param key - The environment variable.
 * @returns The trimmed value.
 * @throws {Error} A tagged config-missing error when it is unset or blank.
 */
const requireCredential = (key: string): string => {
  const value = process.env[key]?.trim()
  if (!value) throw configNotConfiguredError(key, CAPABILITY)
  return value
}

/**
 * Resolves and validates the configuration from the environment. Called on
 * each request, so values resolved into `process.env` after import are used.
 * @returns The validated configuration.
 * @throws {Error} A tagged config error when a value is missing or invalid.
 */
export const resolveConfig = (): WooCommerceConfig => {
  const storeUrl = validateStoreUrl(process.env.WOOCOMMERCE_URL)
  const consumerKey = requireCredential('WOOCOMMERCE_CONSUMER_KEY')
  const consumerSecret = requireCredential('WOOCOMMERCE_CONSUMER_SECRET')
  if (consumerKey.startsWith('cs_') && consumerSecret.startsWith('ck_')) {
    throw invalidConfigError(
      'WOOCOMMERCE_CONSUMER_KEY',
      'It holds the consumer secret (cs_…) and WOOCOMMERCE_CONSUMER_SECRET holds the key (ck_…) — swap them.',
    )
  }
  if (consumerKey.includes(':')) {
    throw invalidConfigError(
      'WOOCOMMERCE_CONSUMER_KEY',
      'It contains a colon. Set it to the consumer key alone (ck_…), and the secret in WOOCOMMERCE_CONSUMER_SECRET.',
    )
  }

  const baseUrl = process.env.WOOCOMMERCE_BASE_URL?.trim()
  const apiRoot = baseUrl
    ? withoutTrailingSlash(
        validateUrl('WOOCOMMERCE_BASE_URL', baseUrl, 'https://shop.example.com/wp-json/wc/v3'),
      )
    : `${storeUrl}${WOOCOMMERCE_API_PATH}`

  return {
    apiRoot,
    authorization: `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`, 'utf8').toString('base64')}`,
    consumerKey,
  }
}
