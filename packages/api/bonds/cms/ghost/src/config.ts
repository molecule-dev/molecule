/**
 * Ghost configuration, resolved from the environment on every request.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when config.js is imported directly.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import type { GhostRequestConfig } from './types.js'

/** Where a Ghost site serves the Content API, relative to `GHOST_URL`. */
export const GHOST_CONTENT_API_PATH = '/ghost/api/content'

/**
 * The `Accept-Version` header: the oldest Content API version the bond's
 * requests and response mapping are written for (Ghost 5).
 */
export const GHOST_ACCEPT_VERSION = 'v5.0'

/** A Content API key as Ghost issues it: 13 random bytes in lowercase hex. */
const CONTENT_API_KEY = /^[0-9a-f]{26}$/

/** An Admin API key (`<24-hex id>:<64-hex secret>`), which must never be used for public reads. */
const ADMIN_API_KEY = /^[0-9a-f]{24}:[0-9a-f]{64}$/i

/** A path that already points into Ghost's API, which `GHOST_URL` must not. */
const API_PATH = /\/ghost\/api(?:\/|$)/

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
      `${key} is invalid — Ghost CMS reads are disabled. Expected ${expected}. Fix it in api/.env.`,
    ),
    { statusCode: 503, errorKey: 'config.notConfigured' },
  )

/**
 * Builds the error for `preview: true`. The Ghost Content API serves published
 * content only, and answering a draft read with published content would hide
 * that, so the read is refused. Tagged 503 `config.notConfigured` like a
 * missing preview credential on other CMS bonds.
 * @returns The tagged error.
 */
export const ghostPreviewUnavailableError = (): Error & { statusCode: number; errorKey: string } =>
  Object.assign(
    new Error(
      'Ghost draft preview (preview: true) is not available: the Ghost Content API serves published content only. ' +
        'Omit preview, or read drafts through the Ghost Admin API.',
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
 * Validates a configured URL: https, or http only for a loopback host (a
 * local test double), with no credentials, query string or fragment.
 * @param key - The environment variable, for the error message.
 * @param raw - The configured value.
 * @param example - A valid value, for the error message.
 * @returns The parsed URL.
 * @throws {Error} A tagged config error when the URL is unusable.
 */
const checkedUrl = (key: string, raw: string, example: string): URL => {
  let url: URL
  try {
    url = new URL(raw)
  } catch (_error) {
    // Intentional: the parse failure is reported as the config error below.
    throw configInvalidError(key, `an absolute URL such as ${example}`)
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw configInvalidError(key, 'an https:// URL (http:// only for localhost)')
  }
  if (url.username || url.password) {
    throw configInvalidError(key, 'a URL without a user name or password')
  }
  if (url.search || url.hash) {
    throw configInvalidError(key, 'a URL without a query string or fragment')
  }
  return url
}

/**
 * Formats a validated URL as a base without a trailing slash.
 * @param url - The validated URL.
 * @returns `origin` + `pathname`, trailing slashes removed.
 */
const baseOf = (url: URL): string => `${url.origin}${url.pathname}`.replace(/\/+$/, '')

/**
 * Reads and checks the Content API key.
 * @returns The key.
 * @throws {Error} A tagged config error when the key is missing or malformed.
 */
const resolveKey = (): string => {
  const key = env('GHOST_CONTENT_API_KEY')
  if (!key) throw configNotConfiguredError('GHOST_CONTENT_API_KEY', 'Ghost CMS reads')
  if (ADMIN_API_KEY.test(key)) {
    throw configInvalidError(
      'GHOST_CONTENT_API_KEY',
      'the Content API key, not the Admin API key (id:secret) — Ghost Admin → Settings → Integrations → your integration → Content API key',
    )
  }
  if (!CONTENT_API_KEY.test(key)) {
    throw configInvalidError(
      'GHOST_CONTENT_API_KEY',
      '26 lowercase hex characters, e.g. 22444f78447824223cefc48062',
    )
  }
  return key
}

/**
 * Resolves the Content API URL and key for one request from the environment.
 * Read on every call — never at import time — so secrets resolved into
 * `process.env` after startup are used on the next read.
 *
 * Requests go to `<GHOST_URL>/ghost/api/content`; `GHOST_BASE_URL` replaces
 * that whole base (a proxy or a test double). `GHOST_URL` is required either
 * way.
 *
 * @returns The resolved request configuration.
 * @throws {Error} A tagged config error when a required setting is missing
 *   or a setting is malformed.
 */
export const resolveGhostRequestConfig = (): GhostRequestConfig => {
  const site = env('GHOST_URL')
  if (!site) throw configNotConfiguredError('GHOST_URL', 'Ghost CMS reads')
  const siteUrl = checkedUrl('GHOST_URL', site, 'https://example.ghost.io')
  if (API_PATH.test(siteUrl.pathname)) {
    throw configInvalidError(
      'GHOST_URL',
      `the site URL without ${GHOST_CONTENT_API_PATH}, e.g. https://example.ghost.io (the bond appends it; GHOST_BASE_URL replaces the whole API URL)`,
    )
  }

  const key = resolveKey()

  const override = env('GHOST_BASE_URL')
  const apiUrl = override
    ? baseOf(
        checkedUrl('GHOST_BASE_URL', override, `https://example.ghost.io${GHOST_CONTENT_API_PATH}`),
      )
    : `${baseOf(siteUrl)}${GHOST_CONTENT_API_PATH}`

  return { apiUrl, key }
}
