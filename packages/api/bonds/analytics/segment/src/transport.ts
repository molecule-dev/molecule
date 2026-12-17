/**
 * Segment HTTP client — a thin `fetch` wrapper around the Tracking API's
 * `POST /identify|/track|/page|/group|/batch`, with retries and failure
 * telemetry. Internal to the package.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { SEGMENT_DEFAULT_BASE_URL } from './constants.js'
import { SegmentApiError } from './errors.js'
import type { SegmentAnalyticsOptions, SegmentErrorBody } from './types.js'

/** The Tracking API endpoints this client posts to. */
export type SegmentEndpoint = 'identify' | 'track' | 'page' | 'group' | 'batch'

/** The connection and retry settings a request is sent with. */
export type SegmentTransportSettings = Pick<
  SegmentAnalyticsOptions,
  'writeKey' | 'baseUrl' | 'maxRetries' | 'retryBaseMs' | 'maxRetryDelayMs' | 'timeoutMs'
>

/** One request to the Tracking API. */
export interface SegmentRequest {
  /** The endpoint to post to. */
  endpoint: SegmentEndpoint
  /** The serialized JSON body. */
  body: string
  /**
   * Whether a final failure is reported through `trackBondFailure`. False only
   * for the `bond.failure` event itself: when Segment is the bonded analytics
   * provider, reporting its own failure would send another failing request.
   */
  reportFailure: boolean
}

/** The bond id `trackBondFailure` records failures under. */
const BOND_ID = 'analytics-segment'

const DEFAULT_MAX_RETRIES = 2
const DEFAULT_RETRY_BASE_MS = 500
const DEFAULT_MAX_RETRY_DELAY_MS = 10_000
const DEFAULT_TIMEOUT_MS = 10_000

/** 4xx statuses Segment's own SDK retries; every other 4xx is final. */
const RETRYABLE_4XX = new Set([408, 410, 429, 460])

/** 5xx statuses that are final: not implemented, HTTP version, network auth. */
const FINAL_5XX = new Set([501, 505, 511])

/**
 * Whether a response status is worth retrying.
 * @param status - The HTTP status.
 * @returns `true` for 408/410/429/460 and every 5xx except 501/505/511.
 */
export const isRetryableStatus = (status: number): boolean =>
  RETRYABLE_4XX.has(status) || (status >= 500 && status < 600 && !FINAL_5XX.has(status))

/**
 * The HTTP date format servers send (`Sun, 06 Nov 1994 08:49:37 GMT`). Checked
 * before `Date.parse`, which also accepts junk such as `-5` or `3.5` as dates.
 */
const IMF_FIXDATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/

/**
 * Parses a `Retry-After` header (delay seconds or an HTTP date).
 * @param header - The header value.
 * @param now - The current time in ms.
 * @returns The wait in ms, or `undefined` when the header is absent or unparseable.
 */
export const retryAfterMs = (
  header: string | null,
  now: number = Date.now(),
): number | undefined => {
  if (!header) return undefined
  const value = header.trim()
  if (/^\d+$/.test(value)) return Number(value) * 1000
  if (!IMF_FIXDATE.test(value)) return undefined
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}

/**
 * A non-negative integer option, or its default when unset or invalid.
 * @param value - The configured value.
 * @param fallback - The default.
 * @returns The value to use.
 */
const count = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback

/**
 * Resolves the API base URL on each call (late secrets resolution is
 * honored), trimming any trailing slash.
 * @param override - The `baseUrl` option, when set.
 * @returns The base URL without a trailing slash.
 */
export const resolveBaseUrl = (override?: string): string =>
  (override || process.env.SEGMENT_BASE_URL || SEGMENT_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Resolves the write key on each call.
 * @param override - The `writeKey` option, when set.
 * @returns The write key.
 * @throws {Error} A `config.notConfigured` error (HTTP 503) when no write key is set.
 */
const resolveWriteKey = (override?: string): string => {
  const writeKey = override || process.env.SEGMENT_WRITE_KEY
  if (!writeKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of sending an unauthenticated request.
    throw configNotConfiguredError('SEGMENT_WRITE_KEY', 'analytics')
  }
  return writeKey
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
    // reported through the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to `{ message, code }`.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): SegmentErrorBody | undefined => {
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  const message =
    typeof record.message === 'string'
      ? record.message
      : typeof record.error === 'string'
        ? record.error
        : undefined
  return {
    ...(message ? { message } : {}),
    ...(typeof record.code === 'string' ? { code: record.code } : {}),
  }
}

/**
 * Waits before a retry.
 * @param ms - How long to wait.
 * @returns Resolves after `ms`.
 */
const sleep = (ms: number): Promise<void> =>
  ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve()

/**
 * Emits `bond.failure` for a request that failed for good. Carries only the
 * failure class (HTTP status, Segment error code, network error name) — never
 * the payload or the write key.
 * @param endpoint - The endpoint that failed.
 * @param error - The final error.
 */
const reportFailure = (endpoint: SegmentEndpoint, error: unknown): void => {
  if (error instanceof SegmentApiError) {
    trackBondFailure({
      bond: BOND_ID,
      operation: endpoint,
      error: { name: `SegmentHttp${error.status}` },
      ...(error.code ? { detail: error.code } : {}),
    })
    return
  }
  trackBondFailure({
    bond: BOND_ID,
    operation: endpoint,
    error: { name: 'SegmentNetworkError' },
    detail: error instanceof Error ? error.name : typeof error,
  })
}

/**
 * Posts one request to the Segment Tracking API. Configuration is read INSIDE
 * the call — never at import time — so a `SEGMENT_WRITE_KEY` /
 * `SEGMENT_BASE_URL` resolved into `process.env` after import is used on the
 * next call. Network errors, 408/410/429/460 and retryable 5xx are retried
 * (`maxRetries`, exponential backoff from `retryBaseMs`, honoring
 * `Retry-After`, each wait capped at `maxRetryDelayMs`); the message keeps its
 * `messageId`, so Segment never counts a retried message twice.
 *
 * @param request - The endpoint, body and whether to report a final failure.
 * @param settings - Write key, base URL, retry and timeout settings.
 * @returns Resolves once Segment accepted the request.
 * @throws {Error} A `config.notConfigured` error when no write key is set.
 * @throws {SegmentApiError} When Segment answers non-2xx after any retries.
 * @throws {TypeError} The `fetch` failure (network error, redirect) after any retries; a timeout throws a `TimeoutError`.
 */
export async function sendToSegment(
  request: SegmentRequest,
  settings: SegmentTransportSettings = {},
): Promise<void> {
  const writeKey = resolveWriteKey(settings.writeKey)
  const url = `${resolveBaseUrl(settings.baseUrl)}/${request.endpoint}`
  const maxRetries = count(settings.maxRetries, DEFAULT_MAX_RETRIES)
  const retryBaseMs = count(settings.retryBaseMs, DEFAULT_RETRY_BASE_MS)
  const maxRetryDelayMs = count(settings.maxRetryDelayMs, DEFAULT_MAX_RETRY_DELAY_MS)
  const timeoutMs = count(settings.timeoutMs, DEFAULT_TIMEOUT_MS)
  const authorization = `Basic ${Buffer.from(`${writeKey}:`).toString('base64')}`

  for (let attempt = 0; ; attempt++) {
    let failure: unknown
    let retryable = true
    let serverDelayMs: number | undefined
    try {
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: authorization,
          'Content-Type': 'application/json',
        },
        body: request.body,
        ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      })
      const text = await response.text()
      if (response.ok) return
      failure = new SegmentApiError(response.status, toErrorBody(parseJson(text)), text)
      retryable = isRetryableStatus(response.status)
      serverDelayMs = retryAfterMs(response.headers.get('retry-after'))
    } catch (error) {
      // A network failure, a refused redirect or a timeout: retried below.
      failure = error
    }

    if (!retryable || attempt >= maxRetries) {
      if (request.reportFailure) reportFailure(request.endpoint, failure)
      throw failure
    }
    await sleep(Math.min(serverDelayMs ?? retryBaseMs * 2 ** attempt, maxRetryDelayMs))
  }
}
