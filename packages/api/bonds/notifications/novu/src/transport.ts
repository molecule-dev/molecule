/**
 * Novu HTTP client — a thin `fetch` wrapper around Novu's REST API v1.
 *
 * @see https://docs.novu.co/api-reference/overview
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { NovuApiError, NovuResponseError, NovuTimeoutError, NovuTriggerError } from './errors.js'
import { isRecord } from './normalize.js'
import type { NovuConfig, NovuErrorBody } from './types.js'

/** Novu Cloud's (US) API origin. Override with `NOVU_BASE_URL` (EU: `https://eu.api.novu.co`). */
export const NOVU_DEFAULT_BASE_URL = 'https://api.novu.co'

/** Request timeout used when the config sets none, in milliseconds. */
export const NOVU_DEFAULT_TIMEOUT_MS = 10_000

/** The bond name reported in `bond.failure` telemetry. */
const BOND = 'notifications-novu'

/** What a missing API key disables, as named in the config-missing error. */
const CAPABILITY = 'Novu notifications'

/** HTTP methods the Novu API uses. */
export type NovuHttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

/**
 * One request to the Novu API.
 */
export interface NovuRequest {
  /** Provider operation name, used in telemetry and error messages. */
  operation: string
  /** HTTP method. */
  method: NovuHttpMethod
  /** Path below `/v1`, starting with `/` (path segments already URL-encoded). */
  path: string
  /** Query parameters; `undefined` values are left out. */
  query?: Record<string, string | number | boolean | undefined>
  /** JSON request body. */
  body?: unknown
}

/**
 * A successful (2xx) Novu response.
 */
export interface NovuResponse {
  /** HTTP status. */
  status: number
  /** Parsed JSON body, or `undefined` when the body was empty or not JSON. */
  body: unknown
}

/** One finished HTTP exchange of any status, before it is judged. */
interface RawExchange {
  status: number
  ok: boolean
  text: string
  retryAfter: string | null
}

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Normalizes Novu's error body. `message` arrives as a string, an array of
 * validation strings, or an object with its own `message`; newer API
 * versions add an `errors` map of field → `{ messages }`.
 * @param parsed - The parsed response body.
 * @returns The normalized body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): NovuErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const messages: string[] = []
  const { message, errors } = parsed
  if (typeof message === 'string') messages.push(message)
  else if (Array.isArray(message)) {
    for (const entry of message) if (typeof entry === 'string') messages.push(entry)
  } else if (isRecord(message) && typeof message.message === 'string') {
    messages.push(message.message)
  }
  if (isRecord(errors)) {
    for (const [field, detail] of Object.entries(errors)) {
      const fieldMessages = isRecord(detail) ? detail.messages : undefined
      if (!Array.isArray(fieldMessages)) continue
      for (const entry of fieldMessages) {
        if (typeof entry === 'string') messages.push(`${field}: ${entry}`)
      }
    }
  }
  return {
    statusCode: typeof parsed.statusCode === 'number' ? parsed.statusCode : undefined,
    messages,
    error: typeof parsed.error === 'string' ? parsed.error : undefined,
  }
}

/**
 * Reads the `Retry-After` header as seconds (delta-seconds or an HTTP date).
 * @param header - The header value, if sent.
 * @returns Seconds to wait, or `undefined` when absent or unreadable.
 */
const parseRetryAfter = (header: string | null): number | undefined => {
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds
  const date = Date.parse(header)
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000))
}

/**
 * Resolves the API origin on each call (late secrets resolution is honored):
 * config, then `NOVU_BASE_URL`, then Novu Cloud US. A trailing slash and a
 * trailing `/v1` are dropped, so both `https://eu.api.novu.co` and
 * `https://eu.api.novu.co/v1` work.
 * @param config - Optional provider config.
 * @returns The origin without a trailing slash or `/v1`.
 */
export const resolveNovuBaseUrl = (config?: NovuConfig): string =>
  (config?.baseUrl || process.env.NOVU_BASE_URL || NOVU_DEFAULT_BASE_URL)
    .replace(/\/+$/, '')
    .replace(/\/v1$/, '')

/**
 * Resolves the request timeout, falling back to the default for a missing
 * or non-positive value.
 * @param config - Optional provider config.
 * @returns The timeout in milliseconds.
 */
const resolveTimeoutMs = (config?: NovuConfig): number => {
  const value = config?.timeoutMs
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : NOVU_DEFAULT_TIMEOUT_MS
}

/**
 * Builds the telemetry error name for a failure, so `bond.failure` classes
 * stay stable and never carry message text (which can hold subscriber data).
 * @param error - The thrown value.
 * @returns A stable class name such as `NovuHttp422`.
 */
const failureNameOf = (error: unknown): string => {
  if (error instanceof NovuApiError) return `NovuHttp${error.status}`
  if (error instanceof NovuTimeoutError) return 'NovuTimeout'
  if (error instanceof NovuTriggerError) return 'NovuTriggerNotProcessed'
  if (error instanceof NovuResponseError) return 'NovuUnexpectedResponse'
  if (error instanceof Error && 'errorKey' in error && error.errorKey === 'config.notConfigured') {
    return 'NovuNotConfigured'
  }
  // Anything else escaped `fetch()` or the body read: DNS, TLS, a reset
  // connection, a refused redirect, an unparseable base URL.
  return 'NovuNetworkError'
}

/**
 * Reports a Novu failure as `bond.failure` telemetry. Never throws. Only the
 * error class (and, for an unprocessed trigger, Novu's status) is sent — no
 * message text, which can hold subscriber data.
 *
 * @param operation - The provider operation that failed.
 * @param error - The thrown value.
 * @param name - Overrides the class name derived from `error`.
 */
export const trackNovuFailure = (operation: string, error: unknown, name?: string): void => {
  trackBondFailure({
    bond: BOND,
    operation,
    error: { name: name ?? failureNameOf(error) },
    ...(error instanceof NovuTriggerError ? { detail: error.triggerStatus } : {}),
  })
}

/**
 * Builds the full request URL.
 * @param config - Optional provider config.
 * @param path - Path below `/v1`.
 * @param query - Query parameters.
 * @returns The absolute URL.
 */
const buildUrl = (
  config: NovuConfig | undefined,
  path: string,
  query: NovuRequest['query'],
): string => {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) params.set(key, String(value))
  }
  const search = params.toString()
  return `${resolveNovuBaseUrl(config)}/v1${path}${search ? `?${search}` : ''}`
}

/**
 * Sends one request and reads the whole body. Environment is read here —
 * never at import time — so a `NOVU_API_KEY` / `NOVU_BASE_URL` resolved into
 * `process.env` after import (a secrets bond resolving at startup) is used.
 * @param request - The request.
 * @param config - Optional provider config.
 * @returns The finished exchange, whatever its status.
 */
const exchange = async (request: NovuRequest, config?: NovuConfig): Promise<RawExchange> => {
  const apiKey = config?.apiKey || process.env.NOVU_API_KEY
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Novu 401 from an unauthenticated request.
    throw configNotConfiguredError('NOVU_API_KEY', CAPABILITY)
  }

  const timeoutMs = resolveTimeoutMs(config)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  const headers: Record<string, string> = {
    Authorization: `ApiKey ${apiKey}`,
    Accept: 'application/json',
  }
  if (request.body !== undefined) headers['Content-Type'] = 'application/json'

  try {
    const response = await fetch(buildUrl(config, request.path, request.query), {
      method: request.method,
      redirect: 'error',
      headers,
      ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
      signal: controller.signal,
    })
    const text = await response.text()
    return {
      status: response.status,
      ok: response.ok,
      text,
      retryAfter: response.headers.get('retry-after'),
    }
  } catch (error) {
    if (timedOut) throw new NovuTimeoutError(request.operation, timeoutMs)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Judges a finished exchange: a 2xx becomes a response, anything else a
 * {@link NovuApiError}.
 * @param raw - The finished exchange.
 * @returns The 2xx response.
 */
const toResponse = (raw: RawExchange): NovuResponse => {
  if (!raw.ok) {
    throw new NovuApiError(
      raw.status,
      toErrorBody(parseJson(raw.text)),
      raw.text,
      parseRetryAfter(raw.retryAfter),
    )
  }
  return { status: raw.status, body: parseJson(raw.text) }
}

/**
 * Calls the Novu API and reports any failure (missing key, HTTP error,
 * timeout, network error) as `bond.failure` telemetry before rethrowing.
 *
 * Use it for Novu endpoints the provider does not wrap (topics, tenants,
 * preferences): the API key, base URL and timeout resolve exactly as for the
 * provider's own calls.
 *
 * @param request - The request.
 * @param config - Optional provider config (API key, base URL, timeout).
 * @returns The 2xx response.
 */
export const novuRequest = async (
  request: NovuRequest,
  config?: NovuConfig,
): Promise<NovuResponse> => {
  try {
    return toResponse(await exchange(request, config))
  } catch (error) {
    trackNovuFailure(request.operation, error)
    throw error
  }
}

/**
 * Like {@link novuRequest}, but an HTTP 404 resolves `null` instead of
 * throwing (and is not reported), for lookups where "not found" is an
 * ordinary answer.
 *
 * @param request - The request.
 * @param config - Optional provider config (API key, base URL, timeout).
 * @returns The 2xx response, or `null` when Novu answered 404.
 */
export const novuRequestOrNull = async (
  request: NovuRequest,
  config?: NovuConfig,
): Promise<NovuResponse | null> => {
  try {
    const raw = await exchange(request, config)
    return raw.status === 404 ? null : toResponse(raw)
  } catch (error) {
    trackNovuFailure(request.operation, error)
    throw error
  }
}
