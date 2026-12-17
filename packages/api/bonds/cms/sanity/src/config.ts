/**
 * Sanity configuration, resolved from the environment on every request.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when config.js is imported directly.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import type { SanityRequestConfig } from './types.js'

/** The dataset read when `SANITY_DATASET` is not set. */
export const SANITY_DEFAULT_DATASET = 'production'

/** The API version used when `SANITY_API_VERSION` is not set. */
export const SANITY_DEFAULT_API_VERSION = '2025-01-01'

/** The oldest API version with perspectives, which keep drafts out of published reads. */
const MIN_API_VERSION = '2021-03-25'

/** The API version that renamed the `previewDrafts` perspective to `drafts`. */
const DRAFTS_PERSPECTIVE_SINCE = '2025-02-19'

const PROJECT_ID = /^[a-z0-9-]{1,64}$/
const DATASET = /^[a-z0-9_-]{1,64}$/
const DATE_VERSION = /^\d{4}-\d{2}-\d{2}$/
/** Visible ASCII only: a token with whitespace or control characters cannot be a header value. */
const TOKEN = /^[\x21-\x7E]+$/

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
      `${key} is invalid — Sanity CMS reads are disabled. Expected ${expected}. Fix it in api/.env.`,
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
 * Validates a base URL override: https, or http only for a loopback host
 * (a local test double), with no query string or fragment.
 * @param raw - The configured value.
 * @returns The URL without a trailing slash.
 * @throws {Error} A tagged config error when the URL is unusable.
 */
const checkedBaseUrl = (raw: string): string => {
  let url: URL
  try {
    url = new URL(raw)
  } catch (_error) {
    // Intentional: the parse failure is reported as the config error below.
    throw configInvalidError(
      'SANITY_BASE_URL',
      'an absolute URL such as https://abc123de.apicdn.sanity.io',
    )
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw configInvalidError('SANITY_BASE_URL', 'an https:// URL (http:// only for localhost)')
  }
  if (url.search || url.hash) {
    throw configInvalidError('SANITY_BASE_URL', 'a URL without a query string or fragment')
  }
  return raw.replace(/\/+$/, '')
}

/**
 * Resolves the API version, accepting an optional leading `v`.
 * @returns The version without the `v` (`YYYY-MM-DD` or `X`).
 * @throws {Error} A tagged config error for a malformed or too-old version.
 */
const resolveApiVersion = (): string => {
  const version = (env('SANITY_API_VERSION') ?? SANITY_DEFAULT_API_VERSION).replace(/^v/, '')
  if (version === 'X') return version
  if (
    !DATE_VERSION.test(version) ||
    Number.isNaN(Date.parse(version)) ||
    version < MIN_API_VERSION
  ) {
    throw configInvalidError(
      'SANITY_API_VERSION',
      `a date (YYYY-MM-DD) no older than ${MIN_API_VERSION}, or X`,
    )
  }
  return version
}

/**
 * Resolves the endpoint, perspective and token for one query from the
 * environment. Read on every call — never at import time — so secrets
 * resolved into `process.env` after startup are used on the next read.
 *
 * Published reads go to the API CDN (`apicdn`) with the `published`
 * perspective, which never returns drafts even with a token. Preview reads
 * go to the live API (`api`) with the drafts perspective and require
 * `SANITY_API_TOKEN`.
 *
 * @param preview - Whether the query reads drafts.
 * @returns The resolved request configuration.
 * @throws {Error} A tagged config error when a required setting is missing
 *   or a setting is malformed.
 */
export const resolveSanityRequestConfig = (preview: boolean): SanityRequestConfig => {
  const projectId = env('SANITY_PROJECT_ID')
  if (!projectId) throw configNotConfiguredError('SANITY_PROJECT_ID', 'Sanity CMS reads')
  if (!PROJECT_ID.test(projectId)) {
    throw configInvalidError(
      'SANITY_PROJECT_ID',
      'lowercase letters, digits and dashes, e.g. abc123de',
    )
  }

  const dataset = env('SANITY_DATASET') ?? SANITY_DEFAULT_DATASET
  if (!DATASET.test(dataset)) {
    throw configInvalidError(
      'SANITY_DATASET',
      'lowercase letters, digits, _ and -, e.g. production',
    )
  }

  const apiVersion = resolveApiVersion()

  const token = env('SANITY_API_TOKEN')
  if (preview && !token) {
    throw configNotConfiguredError('SANITY_API_TOKEN', 'Sanity draft preview (preview: true)')
  }
  if (token && !TOKEN.test(token)) {
    throw configInvalidError(
      'SANITY_API_TOKEN',
      'a token of visible characters with no spaces or line breaks',
    )
  }

  const override = env('SANITY_BASE_URL')
  const base = override
    ? checkedBaseUrl(override)
    : `https://${projectId}.${preview ? 'api' : 'apicdn'}.sanity.io`

  const perspective = !preview
    ? 'published'
    : apiVersion === 'X' || apiVersion >= DRAFTS_PERSPECTIVE_SINCE
      ? 'drafts'
      : 'previewDrafts'

  return {
    endpoint: `${base}/v${apiVersion}/data/query/${dataset}`,
    perspective,
    ...(token ? { token } : {}),
  }
}
