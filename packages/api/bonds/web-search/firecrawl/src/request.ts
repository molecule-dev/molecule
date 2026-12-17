/**
 * Internal Firecrawl HTTP helpers: credential and base-URL resolution, and
 * one `POST` with failure telemetry. Not re-exported from the package barrel.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the runtime
// registry is populated (and `configNotConfiguredError` can name the setup URL)
// even when this module is reached without the package barrel.
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { FIRECRAWL_DEFAULT_BASE_URL, FirecrawlApiError } from './client.js'
import type { FirecrawlErrorBody } from './types.js'

/** The bond id `trackBondFailure` reports under. */
const BOND_ID = 'web-search-firecrawl'

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The first non-empty string of a value Firecrawl may send as a string or a
 * string array (page metadata repeats a tag the page declares twice).
 *
 * @param value - The raw value.
 * @returns The first non-empty string, trimmed, or `undefined`.
 */
export function firstString(value: unknown): string | undefined {
  const candidates: unknown[] = Array.isArray(value) ? value : [value]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return undefined
}

/**
 * Whether a string is an absolute `http:` or `https:` URL.
 *
 * @param value - The candidate URL.
 * @returns `true` only for a parseable http(s) URL.
 */
export const isHttpUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0) return false
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch (_error) {
    // Intentional: an unparseable string is simply not an http(s) URL.
    return false
  }
}

/**
 * Resolves the API key on each call: an explicit override, else
 * `FIRECRAWL_API_KEY` (so a key a secrets bond resolves after import is used).
 *
 * @param override - An explicitly configured key.
 * @param capability - What is disabled without a key (named in the error).
 * @returns The API key.
 */
export function resolveApiKey(override: string | undefined, capability: string): string {
  const apiKey = override || process.env.FIRECRAWL_API_KEY
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured' instead
    // of an opaque Firecrawl 401 from an unauthenticated request.
    throw configNotConfiguredError('FIRECRAWL_API_KEY', capability)
  }
  return apiKey
}

/**
 * Resolves the API base URL on each call: an explicit override, else
 * `FIRECRAWL_BASE_URL`, else Firecrawl's hosted API — without a trailing slash.
 *
 * @param override - An explicitly configured base URL.
 * @returns The base URL.
 */
export function resolveBaseUrl(override: string | undefined): string {
  const baseUrl = (override || process.env.FIRECRAWL_BASE_URL || FIRECRAWL_DEFAULT_BASE_URL)
    .trim()
    .replace(/\/+$/, '')
  if (!isHttpUrl(baseUrl)) {
    throw new TypeError(
      'FIRECRAWL_BASE_URL must be an absolute http(s) URL including the /v1 path, e.g. https://api.firecrawl.dev/v1.',
    )
  }
  return baseUrl
}

/**
 * Narrows a parsed error response to Firecrawl's `{ success, error, code, details }` shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): FirecrawlErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    ...(typeof parsed.success === 'boolean' ? { success: parsed.success } : {}),
    ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
    ...(typeof parsed.code === 'string' ? { code: parsed.code } : {}),
    ...(parsed.details !== undefined ? { details: parsed.details } : {}),
  }
}

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page) is reported by the
    // caller through FirecrawlApiError's quoted raw text.
    return undefined
  }
}

/** One Firecrawl `POST`. */
export interface FirecrawlPostRequest {
  /** The operation name telemetry reports (`search`, `scrape`). */
  operation: string
  /** The endpoint path below the base URL, e.g. `/search`. */
  path: string
  /** The JSON request body. */
  body: Record<string, unknown>
  /** The resolved API key. */
  apiKey: string
  /** The resolved base URL. */
  baseUrl: string
  /** Per-request timeout in milliseconds. */
  timeoutMs: number
}

/**
 * Sends one request and returns the parsed success body.
 *
 * @param request - The request.
 * @returns The response body, a JSON object Firecrawl did not mark `success: false`.
 */
async function send(request: FirecrawlPostRequest): Promise<Record<string, unknown>> {
  const response = await fetch(`${request.baseUrl}${request.path}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${request.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(request.body),
    signal: AbortSignal.timeout(request.timeoutMs),
  })
  const text = await response.text()
  const parsed = parseJson(text)
  if (!response.ok || !isRecord(parsed) || parsed.success === false) {
    throw new FirecrawlApiError(response.status, toErrorBody(parsed), text)
  }
  return parsed
}

/**
 * `POST`s to Firecrawl. Every vendor failure — an HTTP error, a `success: false`
 * body, a non-JSON body, a network failure or a timeout — is reported through
 * `trackBondFailure` before it is rethrown unchanged.
 *
 * @param request - The request.
 * @returns The response body, a JSON object Firecrawl did not mark `success: false`.
 */
export async function firecrawlPost(
  request: FirecrawlPostRequest,
): Promise<Record<string, unknown>> {
  try {
    return await send(request)
  } catch (error) {
    // Only the error class travels: messages can quote the scraped URL or the
    // query, which are request content, never telemetry.
    const name =
      error instanceof FirecrawlApiError
        ? `FirecrawlHttp${error.status}`
        : error instanceof Error
          ? error.name
          : 'FirecrawlError'
    trackBondFailure({
      bond: BOND_ID,
      operation: request.operation,
      error: { name },
      ...(error instanceof FirecrawlApiError && error.code ? { detail: error.code } : {}),
    })
    throw error
  }
}
