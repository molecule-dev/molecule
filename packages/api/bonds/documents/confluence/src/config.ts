/**
 * Confluence configuration, resolved from the environment on every call.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when config.js is imported directly.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import type { ConfluenceRequestConfig } from './types.js'

/** The REST API v2 path every Confluence Cloud site serves. */
export const CONFLUENCE_API_PATH = '/wiki/api/v2'

/** The REST API v1 path CQL search is served from (v2 has no search). */
export const CONFLUENCE_SEARCH_API_PATH = '/wiki/rest/api'

/** The capability named in "not configured" errors. */
const CAPABILITY = 'Confluence documents'

/**
 * A DNS hostname: dot-separated labels of letters, digits and inner hyphens,
 * at least two labels, at most 253 characters, and a top-level label that
 * starts with a letter (so an IPv4 address is refused).
 */
const HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** An email address that can be the user part of HTTP Basic auth: no whitespace, controls or `:`. */
const EMAIL = /^[^\s\p{Cc}:@]+@[^\s\p{Cc}:@]+$/u

/** Visible ASCII only: a token with whitespace or control characters cannot go in a header. */
const API_TOKEN = /^[\x21-\x7E]+$/

/** A Confluence space id: a positive 64-bit integer, in decimal. */
const SPACE_ID = /^[1-9]\d{0,18}$/

/** Hosts where a plain-http `CONFLUENCE_BASE_URL` is allowed (a local test double). */
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']

/**
 * Builds the error for a setting that is present but malformed. Tagged like
 * `configNotConfiguredError` (503 `config.notConfigured`) because the bond
 * cannot work until the setting is fixed. The value itself is never echoed:
 * a malformed domain or URL may carry credentials.
 * @param key - The environment variable.
 * @param expected - What a valid value looks like.
 * @returns The tagged error.
 */
export const configInvalidError = (
  key: string,
  expected: string,
): Error & { statusCode: number; errorKey: string } =>
  Object.assign(
    new Error(
      `${key} is invalid — ${CAPABILITY} are disabled. Expected ${expected}. Fix it in api/.env.`,
    ),
    { statusCode: 503, errorKey: 'config.notConfigured' },
  )

/**
 * Reads an environment variable, treating an empty or blank value as unset.
 * @param key - The environment variable.
 * @returns The trimmed value, or `undefined`.
 */
const env = (key: string): string | undefined => process.env[key]?.trim() || undefined

/**
 * Reads a required environment variable.
 * @param key - The environment variable.
 * @returns The trimmed value.
 * @throws {Error} A tagged 503 `config.notConfigured` error when it is unset or blank.
 */
const requiredEnv = (key: string): string => {
  const value = env(key)
  if (!value) throw configNotConfiguredError(key, CAPABILITY)
  return value
}

/**
 * Checks a `CONFLUENCE_DOMAIN` value: a bare hostname such as
 * `your-site.atlassian.net`. A scheme, credentials, a port, a path, a query or
 * a fragment is refused with a message naming the fix, so the token is only
 * ever sent to the host the value names.
 *
 * @param value - The configured value.
 * @returns The hostname, trimmed and lower-cased.
 * @throws {Error} A tagged config error when the value is not a bare hostname.
 */
export const validateConfluenceDomain = (value: string): string => {
  const domain = value.trim().toLowerCase()
  const hostname = 'the site hostname only, such as your-site.atlassian.net'
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(domain)) {
    throw configInvalidError(
      'CONFLUENCE_DOMAIN',
      `${hostname} — without a scheme such as https:// (set CONFLUENCE_BASE_URL for a full API URL)`,
    )
  }
  if (domain.includes('@')) {
    throw configInvalidError(
      'CONFLUENCE_DOMAIN',
      `${hostname} — without credentials (user@ or user:pass@)`,
    )
  }
  if (/[/?#\\]/.test(domain)) {
    throw configInvalidError(
      'CONFLUENCE_DOMAIN',
      `${hostname} — without a path such as /wiki, a query or a fragment`,
    )
  }
  if (domain.includes(':')) {
    throw configInvalidError('CONFLUENCE_DOMAIN', `${hostname} — without a port`)
  }
  if (!HOSTNAME.test(domain)) {
    throw configInvalidError(
      'CONFLUENCE_DOMAIN',
      `${hostname} (letters, digits, hyphens and dots; not an IP address)`,
    )
  }
  return domain
}

/**
 * Validates a `CONFLUENCE_BASE_URL` override: https (http only for a loopback
 * test double), no credentials, query or fragment, ending in `/api/v2`. The
 * search base is the same URL with `/api/v2` replaced by `/rest/api`.
 *
 * @param raw - The configured value.
 * @returns The v2 base and the search base, without trailing slashes.
 * @throws {Error} A tagged config error when the URL is unusable.
 */
const checkedBaseUrl = (raw: string): { baseUrl: string; searchBaseUrl: string } => {
  let url: URL
  try {
    url = new URL(raw)
  } catch (_error) {
    // Intentional: the parse failure is reported as the config error below.
    throw configInvalidError(
      'CONFLUENCE_BASE_URL',
      'an absolute URL such as https://your-site.atlassian.net/wiki/api/v2',
    )
  }
  const loopback = LOOPBACK_HOSTS.includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw configInvalidError('CONFLUENCE_BASE_URL', 'an https:// URL (http:// only for localhost)')
  }
  if (url.username || url.password) {
    throw configInvalidError(
      'CONFLUENCE_BASE_URL',
      'a URL without credentials (set CONFLUENCE_EMAIL and CONFLUENCE_API_TOKEN instead)',
    )
  }
  if (url.search || url.hash || raw.includes('?') || raw.includes('#')) {
    throw configInvalidError('CONFLUENCE_BASE_URL', 'a URL without a query string or fragment')
  }
  const baseUrl = `${url.origin}${url.pathname}`.replace(/\/+$/, '')
  if (!baseUrl.endsWith('/api/v2')) {
    throw configInvalidError(
      'CONFLUENCE_BASE_URL',
      'the REST API v2 base, ending in /api/v2 (such as https://your-site.atlassian.net/wiki/api/v2), because search() calls /rest/api beside it',
    )
  }
  return { baseUrl, searchBaseUrl: `${baseUrl.slice(0, -'/api/v2'.length)}/rest/api` }
}

/**
 * Builds the HTTP Basic `Authorization` header value. The email may hold
 * non-ASCII characters, so the pair is encoded as UTF-8 before base64.
 *
 * @param email - The account email.
 * @param token - The API token.
 * @returns The header value.
 */
export const basicAuthorization = (email: string, token: string): string =>
  `Basic ${Buffer.from(`${email}:${token}`, 'utf8').toString('base64')}`

/**
 * Resolves the configuration for one call from the environment. Read on
 * every call — never at import time — so secrets resolved into `process.env`
 * after startup are used on the next call.
 *
 * @returns The resolved request configuration.
 * @throws {Error} A tagged 503 `config.notConfigured` error when
 *   `CONFLUENCE_DOMAIN`, `CONFLUENCE_EMAIL` or `CONFLUENCE_API_TOKEN` is
 *   missing, or any setting is malformed.
 */
export const resolveConfluenceConfig = (): ConfluenceRequestConfig => {
  const domain = validateConfluenceDomain(requiredEnv('CONFLUENCE_DOMAIN'))
  const email = requiredEnv('CONFLUENCE_EMAIL')
  if (!EMAIL.test(email)) {
    throw configInvalidError(
      'CONFLUENCE_EMAIL',
      'the email address of the Atlassian account, such as docs-bot@your-company.com (no spaces or colons)',
    )
  }
  const token = requiredEnv('CONFLUENCE_API_TOKEN')
  if (!API_TOKEN.test(token)) {
    throw configInvalidError(
      'CONFLUENCE_API_TOKEN',
      'an Atlassian API token of visible characters with no spaces or line breaks',
    )
  }
  const override = env('CONFLUENCE_BASE_URL')
  const urls = override
    ? checkedBaseUrl(override)
    : {
        baseUrl: `https://${domain}${CONFLUENCE_API_PATH}`,
        searchBaseUrl: `https://${domain}${CONFLUENCE_SEARCH_API_PATH}`,
      }
  const spaceId = env('CONFLUENCE_SPACE_ID')
  if (spaceId !== undefined && !SPACE_ID.test(spaceId)) {
    throw configInvalidError(
      'CONFLUENCE_SPACE_ID',
      `the numeric id of a space, not its key (look it up with GET https://${domain}${CONFLUENCE_API_PATH}/spaces?keys=<KEY>)`,
    )
  }
  return {
    ...urls,
    siteUrl: `https://${domain}/wiki`,
    authorization: basicAuthorization(email, token),
    ...(spaceId !== undefined ? { spaceId } : {}),
  }
}
