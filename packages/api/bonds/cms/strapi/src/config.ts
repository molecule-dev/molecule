/**
 * Strapi configuration, resolved from the environment on every request.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when config.js is imported directly.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import type { StrapiRequestConfig } from './types.js'

/** The REST API path Strapi serves under its server URL (`api.rest.prefix`, `/api` by default). */
export const STRAPI_API_PATH = '/api'

/** Visible ASCII only: a token with whitespace or control characters cannot be a header value. */
const TOKEN = /^[\x21-\x7E]+$/

/** Host name suffixes that only resolve on a private network. */
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.flycast']

/** An IPv4 address in dotted form (WHATWG URL parsing normalizes every other IPv4 form to it). */
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/

/** A unique local IPv6 address (`fc00::/7`), as the bracketed host of a parsed URL. */
const IPV6_UNIQUE_LOCAL = /^\[f[cd][0-9a-f]{2}:/

/**
 * Builds the error for a setting that is present but malformed. Tagged like
 * `configNotConfiguredError` (503 `config.notConfigured`) because the bond
 * cannot work until the setting is fixed. The value itself is never echoed.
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
      `${key} is invalid — Strapi CMS reads are disabled. Expected ${expected}. Fix it in api/.env.`,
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
 * Whether a host can only be reached over a private network, where plain
 * `http://` does not expose the API token to the internet: localhost and
 * loopback, a single-label name (a Docker Compose or Kubernetes service), a
 * `.local` / `.internal` / `.localhost` / `.flycast` name, or a private IPv4
 * or unique local IPv6 address.
 * @param hostname - `URL.hostname` (lowercase; IPv6 in brackets).
 * @returns `true` for a private-network host.
 */
export const isPrivateNetworkHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase()
  if (host.startsWith('[')) return host === '[::1]' || IPV6_UNIQUE_LOCAL.test(host)
  const ipv4 = IPV4.exec(host)
  if (ipv4) {
    const first = Number(ipv4[1])
    const second = Number(ipv4[2])
    return (
      first === 127 ||
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    )
  }
  return (
    host === 'localhost' ||
    !host.includes('.') ||
    PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))
  )
}

/**
 * Validates a server or API URL setting: https, or http only for a
 * private-network host, with no credentials, query string or fragment.
 * @param key - The environment variable.
 * @param raw - The configured value.
 * @param example - A valid value, for the error message.
 * @returns The normalized URL without a trailing slash.
 * @throws {Error} A tagged config error when the URL is unusable.
 */
const checkedUrl = (key: string, raw: string, example: string): string => {
  let url: URL
  try {
    url = new URL(raw)
  } catch (_error) {
    // Intentional: the parse failure is reported as the config error below.
    throw configInvalidError(key, `an absolute URL such as ${example}`)
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && isPrivateNetworkHost(url.hostname))
  ) {
    throw configInvalidError(
      key,
      'an https:// URL (http:// only for a private-network host: localhost, a Docker or ' +
        'Kubernetes service name, a .local or .internal name, or a 10.x, 172.16-31.x or ' +
        '192.168.x address)',
    )
  }
  if (url.username || url.password) {
    throw configInvalidError(
      key,
      'a URL without a user name or password (put the API token in STRAPI_API_TOKEN)',
    )
  }
  if (url.search || url.hash) {
    throw configInvalidError(key, 'a URL without a query string or fragment')
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

/**
 * Resolves the server URL, API URL and token for one request from the
 * environment. Read on every call — never at import time — so secrets
 * resolved into `process.env` after startup are used on the next read.
 *
 * The API is `STRAPI_BASE_URL` when set, else `<STRAPI_URL>/api`. A draft
 * read needs `STRAPI_API_TOKEN`: it throws rather than silently reading
 * published content, or drafts through the Public role.
 *
 * @param preview - Whether the request reads drafts.
 * @returns The resolved request configuration.
 * @throws {Error} A tagged config error when a required setting is missing
 *   or a setting is malformed.
 */
export const resolveStrapiRequestConfig = (preview: boolean): StrapiRequestConfig => {
  const server = env('STRAPI_URL')
  if (!server) throw configNotConfiguredError('STRAPI_URL', 'Strapi CMS reads')
  const serverUrl = checkedUrl('STRAPI_URL', server, 'https://cms.example.com')

  const base = env('STRAPI_BASE_URL')
  const apiUrl = base
    ? checkedUrl('STRAPI_BASE_URL', base, 'https://cms.example.com/api')
    : `${serverUrl}${STRAPI_API_PATH}`

  const token = env('STRAPI_API_TOKEN')
  if (token !== undefined && !TOKEN.test(token)) {
    throw configInvalidError(
      'STRAPI_API_TOKEN',
      'a token of visible characters with no spaces or line breaks',
    )
  }
  if (preview && token === undefined) {
    throw configNotConfiguredError('STRAPI_API_TOKEN', 'Strapi draft preview (preview: true)')
  }

  return { serverUrl, apiUrl, ...(token === undefined ? {} : { token }) }
}
