/**
 * Shopify configuration — read from the environment on EVERY call (never at
 * import time) and validated before anything is sent.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so a
// "not configured" error carries the secret's description and setup URL.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The Admin API version requested when `SHOPIFY_API_VERSION` is not set. */
export const SHOPIFY_DEFAULT_API_VERSION = '2025-04'

/**
 * A store's permanent myshopify.com hostname: one DNS label (lower-case
 * letters, digits, inner hyphens) followed by `.myshopify.com`. Anything
 * else — a scheme, a path, a port, credentials, `..`, a custom domain — is
 * rejected.
 */
const STORE_DOMAIN_FORMAT = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/

/** A dated Admin API version (`2026-10`) or `unstable`. */
const API_VERSION_FORMAT = /^(?:\d{4}-(?:0[1-9]|1[0-2])|unstable)$/

/** Hosts a plain-http `SHOPIFY_BASE_URL` may point at (a local test double). */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** The resolved, validated endpoints for one call. */
export interface ShopifyEndpoints {
  /** The validated store hostname, e.g. `my-store.myshopify.com`. */
  storeDomain: string
  /** The API origin (plus any proxy path prefix), without a trailing slash. */
  origin: string
  /** The Admin API version in the URL. */
  apiVersion: string
  /** The GraphQL Admin API endpoint. */
  graphqlUrl: string
  /** The OAuth token endpoint used by the client credentials grant. */
  tokenUrl: string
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
  Object.assign(new Error(`${key} is invalid — Shopify commerce is disabled. ${rule}`), {
    statusCode: 503,
    errorKey: 'config.notConfigured',
  })

/**
 * Validates `SHOPIFY_STORE_DOMAIN`. Surrounding whitespace is ignored and
 * letters are compared lower-case; nothing else is normalized.
 * @param value - The raw environment value.
 * @returns The hostname.
 * @throws {Error} A tagged config error when it is missing or not a myshopify.com hostname.
 */
export const validateStoreDomain = (value: string | undefined): string => {
  const domain = (value ?? '').trim().toLowerCase()
  if (!domain) throw configNotConfiguredError('SHOPIFY_STORE_DOMAIN', 'Shopify commerce')
  if (!STORE_DOMAIN_FORMAT.test(domain)) {
    throw invalidConfigError(
      'SHOPIFY_STORE_DOMAIN',
      "Set it to the store's myshopify.com hostname only, e.g. my-store.myshopify.com — " +
        'no https://, path, port or slash, and not a custom domain.',
    )
  }
  return domain
}

/**
 * Validates `SHOPIFY_BASE_URL`: an absolute https URL (http only for a
 * loopback test double) with no credentials, query or fragment.
 * @param value - The raw environment value.
 * @returns The origin plus any path prefix, without a trailing slash.
 * @throws {Error} A tagged config error when the value is not such a URL.
 */
const validateBaseUrl = (value: string): string => {
  const url = URL.canParse(value.trim()) ? new URL(value.trim()) : undefined
  const loopbackHttp = url?.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)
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
      'SHOPIFY_BASE_URL',
      'Set it to an absolute https:// URL (http:// only for localhost) with no user:password@, ' +
        '?query or #fragment — or unset it to call https://<SHOPIFY_STORE_DOMAIN>.',
    )
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

/**
 * Resolves and validates the endpoints from the environment. Called on each
 * request, so values resolved into `process.env` after import are used.
 * @returns The validated endpoints.
 * @throws {Error} A tagged config error when a value is missing or invalid.
 */
export const resolveEndpoints = (): ShopifyEndpoints => {
  const storeDomain = validateStoreDomain(process.env.SHOPIFY_STORE_DOMAIN)

  const apiVersion = (process.env.SHOPIFY_API_VERSION || SHOPIFY_DEFAULT_API_VERSION).trim()
  if (!API_VERSION_FORMAT.test(apiVersion)) {
    throw invalidConfigError(
      'SHOPIFY_API_VERSION',
      'Set it to a release such as 2026-10 (YYYY-MM) or unstable, or unset it.',
    )
  }

  const baseUrl = process.env.SHOPIFY_BASE_URL
  const origin = baseUrl ? validateBaseUrl(baseUrl) : `https://${storeDomain}`
  return {
    storeDomain,
    origin,
    apiVersion,
    graphqlUrl: `${origin}/admin/api/${apiVersion}/graphql.json`,
    tokenUrl: `${origin}/admin/oauth/access_token`,
  }
}
