/**
 * Contentful configuration, resolved from the environment on every request.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when config.js is imported directly.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import type { ContentfulRequestConfig } from './types.js'

/** The Content Delivery API (published content). */
export const CONTENTFUL_DELIVERY_BASE_URL = 'https://cdn.contentful.com'

/** The Content Preview API (drafts). */
export const CONTENTFUL_PREVIEW_BASE_URL = 'https://preview.contentful.com'

/** The environment read when `CONTENTFUL_ENVIRONMENT` is not set. */
export const CONTENTFUL_DEFAULT_ENVIRONMENT = 'master'

const SPACE_ID = /^[A-Za-z0-9]{1,64}$/
const ENVIRONMENT_ID = /^[A-Za-z0-9_.-]{1,64}$/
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
      `${key} is invalid — Contentful CMS reads are disabled. Expected ${expected}. Fix it in api/.env.`,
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
      'CONTENTFUL_BASE_URL',
      'an absolute URL such as https://cdn.contentful.com',
    )
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw configInvalidError('CONTENTFUL_BASE_URL', 'an https:// URL (http:// only for localhost)')
  }
  if (url.search || url.hash) {
    throw configInvalidError('CONTENTFUL_BASE_URL', 'a URL without a query string or fragment')
  }
  return raw.replace(/\/+$/, '')
}

/**
 * Reads the access token for a request: the delivery token for published
 * reads, the preview token for draft reads.
 * @param preview - Whether the request reads drafts.
 * @returns The token.
 * @throws {Error} A tagged config error when the token is missing or malformed.
 */
const resolveToken = (preview: boolean): string => {
  const key = preview ? 'CONTENTFUL_PREVIEW_TOKEN' : 'CONTENTFUL_ACCESS_TOKEN'
  const token = env(key)
  if (!token) {
    throw configNotConfiguredError(
      key,
      preview ? 'Contentful draft preview (preview: true)' : 'Contentful CMS reads',
    )
  }
  if (!TOKEN.test(token)) {
    throw configInvalidError(key, 'a token of visible characters with no spaces or line breaks')
  }
  return token
}

/**
 * Resolves the environment URL and token for one request from the
 * environment. Read on every call — never at import time — so secrets
 * resolved into `process.env` after startup are used on the next read.
 *
 * Published reads go to the Content Delivery API with
 * `CONTENTFUL_ACCESS_TOKEN`; preview reads go to the Content Preview API with
 * `CONTENTFUL_PREVIEW_TOKEN`. `CONTENTFUL_BASE_URL` replaces both hosts.
 *
 * @param preview - Whether the request reads drafts.
 * @returns The resolved request configuration.
 * @throws {Error} A tagged config error when a required setting is missing
 *   or a setting is malformed.
 */
export const resolveContentfulRequestConfig = (preview: boolean): ContentfulRequestConfig => {
  const spaceId = env('CONTENTFUL_SPACE_ID')
  if (!spaceId) throw configNotConfiguredError('CONTENTFUL_SPACE_ID', 'Contentful CMS reads')
  if (!SPACE_ID.test(spaceId)) {
    throw configInvalidError('CONTENTFUL_SPACE_ID', 'letters and digits, e.g. cfexampleapi')
  }

  const environment = env('CONTENTFUL_ENVIRONMENT') ?? CONTENTFUL_DEFAULT_ENVIRONMENT
  if (!ENVIRONMENT_ID.test(environment)) {
    throw configInvalidError(
      'CONTENTFUL_ENVIRONMENT',
      'letters, digits, _, . and -, e.g. master or staging',
    )
  }

  const token = resolveToken(preview)

  const override = env('CONTENTFUL_BASE_URL')
  const base = override
    ? checkedBaseUrl(override)
    : preview
      ? CONTENTFUL_PREVIEW_BASE_URL
      : CONTENTFUL_DELIVERY_BASE_URL

  return { environmentUrl: `${base}/spaces/${spaceId}/environments/${environment}`, token }
}
