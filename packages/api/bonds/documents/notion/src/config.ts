/**
 * Notion configuration, resolved from the environment on every request.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when config.js is imported directly.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import type { NotionRequestConfig } from './types.js'

/** The Notion API, used when `NOTION_BASE_URL` is not set. */
export const NOTION_DEFAULT_BASE_URL = 'https://api.notion.com/v1'

/** The `Notion-Version` header every request sends. */
export const NOTION_VERSION = '2022-06-28'

/** Visible ASCII only: a key with whitespace or control characters cannot be a header value. */
const API_KEY = /^[\x21-\x7E]+$/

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
      `${key} is invalid — Notion documents are disabled. Expected ${expected}. Fix it in api/.env.`,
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
    throw configInvalidError('NOTION_BASE_URL', 'an absolute URL such as https://api.notion.com/v1')
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw configInvalidError('NOTION_BASE_URL', 'an https:// URL (http:// only for localhost)')
  }
  if (url.search || url.hash) {
    throw configInvalidError('NOTION_BASE_URL', 'a URL without a query string or fragment')
  }
  return raw.replace(/\/+$/, '')
}

/**
 * Resolves the base URL and key for one request from the environment. Read
 * on every call — never at import time — so secrets resolved into
 * `process.env` after startup are used on the next request.
 *
 * @returns The resolved request configuration.
 * @throws {Error} A tagged config error when `NOTION_API_KEY` is missing or a
 *   setting is malformed.
 */
export const resolveNotionConfig = (): NotionRequestConfig => {
  const apiKey = env('NOTION_API_KEY')
  if (!apiKey) throw configNotConfiguredError('NOTION_API_KEY', 'Notion documents')
  if (!API_KEY.test(apiKey)) {
    throw configInvalidError(
      'NOTION_API_KEY',
      'a key of visible characters with no spaces or line breaks',
    )
  }
  const override = env('NOTION_BASE_URL')
  return { baseUrl: override ? checkedBaseUrl(override) : NOTION_DEFAULT_BASE_URL, apiKey }
}
