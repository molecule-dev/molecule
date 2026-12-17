/**
 * Datadog HTTP client — thin `fetch` wrappers around the metrics intake
 * (`POST /api/v2/series`) and the events API (`POST /api/v1/events`).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  DatadogErrorBody,
  DatadogEvent,
  DatadogMetricSeries,
  DatadogRequestOptions,
  DatadogSubmitResult,
} from './types.js'

/** Datadog site used when `DD_SITE` is unset (US1). */
export const DATADOG_DEFAULT_SITE = 'datadoghq.com'

/**
 * Datadog's REST API base URL for the default site. The base URL is
 * `https://api.<DD_SITE>`; override the whole URL with `DD_BASE_URL`.
 */
export const DATADOG_DEFAULT_BASE_URL = 'https://api.datadoghq.com'

/** Path of the v2 metrics intake endpoint. */
export const DATADOG_SERIES_PATH = '/api/v2/series'

/** Path of the v1 events endpoint. */
export const DATADOG_EVENTS_PATH = '/api/v1/events'

/** Request timeout used when the caller passes none. */
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000

/** Bond name reported to `trackBondFailure`. */
const BOND_NAME = 'monitoring-datadog'

/**
 * Whether a Datadog HTTP status is worth retrying: a request timeout, rate
 * limiting, or a server-side failure. Any other 4xx (a bad key, a malformed
 * or oversized payload) fails the same way on every retry.
 * @param status - HTTP status of the response.
 * @returns `true` for 408, 429 and 5xx.
 */
const isRetryableStatus = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500

/**
 * A non-2xx response from the Datadog API.
 *
 * `status` is the HTTP status, `code` is the first message of Datadog's
 * `errors` array (Datadog sends no machine-readable code), `body` is the
 * parsed error body, and `retryable` is `true` for 408, 429 and 5xx answers.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: Datadog's status
 * describes OUR request to Datadog (a 403 is a bad API key), not the caller's
 * request to the app, so the API middleware must fall through to its generic
 * 500 rather than echo it.
 */
export class DatadogApiError extends Error {
  /** HTTP status of the Datadog response. */
  readonly status: number
  /** First message of Datadog's `errors` array, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was Datadog's JSON error shape. */
  readonly body: DatadogErrorBody | undefined
  /** Whether the same request may succeed later (408, 429, 5xx). */
  readonly retryable: boolean

  /**
   * Builds the error from a non-2xx Datadog response.
   * @param status - HTTP status of the response.
   * @param path - The request path (e.g. `/api/v2/series`), for the message.
   * @param body - The parsed error body, if the response was Datadog's JSON error shape.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   */
  constructor(status: number, path: string, body: DatadogErrorBody | undefined, rawBody: string) {
    const detail =
      body && body.errors.length > 0
        ? body.errors.join('; ')
        : rawBody.trim().slice(0, 500) || 'no response body'
    super(`Datadog API error ${status} on POST ${path}: ${detail}`)
    this.name = 'DatadogApiError'
    this.status = status
    this.code = body?.errors[0]
    this.body = body
    this.retryable = isRetryableStatus(status)
  }
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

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
 * Reads the string entries of a body's `errors` array.
 * @param parsed - The parsed response body.
 * @returns The error messages, or `undefined` when the body has no `errors` array.
 */
const readErrors = (parsed: unknown): string[] | undefined => {
  if (!isRecord(parsed) || !Array.isArray(parsed.errors)) return undefined
  return parsed.errors.filter((entry): entry is string => typeof entry === 'string')
}

/** A bare hostname: dot-separated labels of lowercase letters, digits and inner hyphens. */
const SITE_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored): `DD_BASE_URL` when set, else `https://api.<DD_SITE>`,
 * else {@link DATADOG_DEFAULT_BASE_URL}. A trailing slash is trimmed.
 *
 * @returns The base URL without a trailing slash.
 * @throws {TypeError} When `DD_BASE_URL` is not a plain http(s) base URL, or
 *   `DD_SITE` is not a bare site such as `datadoghq.eu`.
 */
export const resolveBaseUrl = (): string => {
  const override = process.env.DD_BASE_URL?.trim()
  if (override) {
    // Checked with canParse rather than a caught `new URL()` error: that
    // error carries the input, and a proxy URL may carry credentials. The
    // value is never echoed.
    if (!URL.canParse(override)) {
      throw new TypeError(
        'DD_BASE_URL is not a valid URL. Set it to an http(s) base URL such as https://api.datadoghq.com, or unset it to use DD_SITE.',
      )
    }
    const url = new URL(override)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new TypeError('DD_BASE_URL must start with http:// or https://.')
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new TypeError(
        'DD_BASE_URL must not contain credentials, a query string or a fragment. The API key goes in DD_API_KEY.',
      )
    }
    if (/\/api\/v\d+(?:\/|$)/.test(url.pathname)) {
      throw new TypeError(
        'DD_BASE_URL is the base URL only: remove the /api/v... path (this bond adds /api/v2/series and /api/v1/events).',
      )
    }
    return override.replace(/\/+$/, '')
  }

  const site = (process.env.DD_SITE?.trim() || DATADOG_DEFAULT_SITE).toLowerCase()
  if (!SITE_PATTERN.test(site) || /^(?:app|api)\./.test(site)) {
    throw new TypeError(
      `DD_SITE must be a bare Datadog site such as datadoghq.com, datadoghq.eu or us5.datadoghq.com, without https:// or an app./api. prefix (got ${JSON.stringify(site.slice(0, 100))}).`,
    )
  }
  return `https://api.${site}`
}

/**
 * Reads `DD_API_KEY` from the environment.
 * @param capability - What the key is needed for, for the config-missing error.
 * @returns The trimmed API key.
 * @throws {Error} A config-missing error tagged `statusCode: 503` when the key is unset.
 * @throws {TypeError} When the key contains characters an HTTP header cannot carry.
 */
const readApiKey = (capability: string): string => {
  const apiKey = process.env.DD_API_KEY?.trim()
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Datadog 403 from an unauthenticated request.
    throw configNotConfiguredError('DD_API_KEY', capability)
  }
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new TypeError(
      'DD_API_KEY contains spaces or non-ASCII characters and cannot be sent. Copy the key again from Datadog → Organization Settings → API Keys.',
    )
  }
  return apiKey
}

/**
 * Sends one JSON payload to a Datadog intake endpoint. Environment is read
 * INSIDE the call — never at import time — so a `DD_API_KEY` / `DD_SITE` /
 * `DD_BASE_URL` resolved into `process.env` after import is used.
 *
 * @param path - The endpoint path.
 * @param payload - The JSON body.
 * @param operation - The operation name reported to `trackBondFailure`.
 * @param capability - What the key is needed for, for the config-missing error.
 * @param options - Per-request options.
 * @returns The status and any errors Datadog listed in an accepted response.
 */
const post = async (
  path: string,
  payload: unknown,
  operation: string,
  capability: string,
  options: DatadogRequestOptions | undefined,
): Promise<DatadogSubmitResult> => {
  const apiKey = readApiKey(capability)
  const url = `${resolveBaseUrl()}${path}`
  const body = JSON.stringify(payload)

  try {
    const response = await fetch(url, {
      method: 'POST',
      // Never follow a redirect: it would resend DD-API-KEY to another host.
      redirect: 'error',
      headers: {
        'DD-API-KEY': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body,
      signal: AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    })

    const text = await response.text()
    const parsed = parseJson(text)
    const errors = readErrors(parsed)

    if (!response.ok) {
      throw new DatadogApiError(response.status, path, errors ? { errors } : undefined, text)
    }

    return { status: response.status, errors: errors ?? [] }
  } catch (error) {
    if (error instanceof DatadogApiError) {
      trackBondFailure({
        bond: BOND_NAME,
        operation,
        error: { name: `DatadogHttp${error.status}` },
        detail: error.message,
      })
    } else {
      // A network failure, a refused redirect or a request timeout.
      trackBondFailure({ bond: BOND_NAME, operation, error })
    }
    throw error
  }
}

/**
 * Submits metric series to `POST /api/v2/series`.
 *
 * Datadog keeps points no older than one hour and no more than ten minutes
 * in the future, and refuses a body above 512000 bytes (413).
 *
 * @param series - The series to submit.
 * @param options - Per-request options.
 * @returns The status (202) and any errors Datadog listed for refused points.
 * @throws {DatadogApiError} On a non-2xx answer.
 * @throws {Error} A config-missing error when `DD_API_KEY` is unset.
 */
export const submitSeries = (
  series: DatadogMetricSeries[],
  options?: DatadogRequestOptions,
): Promise<DatadogSubmitResult> =>
  post(DATADOG_SERIES_PATH, { series }, 'submitSeries', 'Datadog metrics export', options)

/**
 * Posts one event to `POST /api/v1/events`.
 *
 * Datadog refuses an event dated more than 18 hours in the past, cuts the
 * title at 100 characters and the text at 4000.
 *
 * @param event - The event to post.
 * @param options - Per-request options.
 * @returns The status (202) and any errors Datadog listed.
 * @throws {DatadogApiError} On a non-2xx answer.
 * @throws {Error} A config-missing error when `DD_API_KEY` is unset.
 */
export const submitEvent = (
  event: DatadogEvent,
  options?: DatadogRequestOptions,
): Promise<DatadogSubmitResult> =>
  post(DATADOG_EVENTS_PATH, event, 'submitEvent', 'Datadog event export', options)
