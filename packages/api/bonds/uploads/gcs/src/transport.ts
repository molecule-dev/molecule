/**
 * Cloud Storage HTTP plumbing — the base URL, the vendor error type, deadlines and failure
 * telemetry shared by every request this bond makes through the global `fetch`.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import type { GcsErrorBody } from './types.js'

/** Cloud Storage's REST API base URL. Override with `GCS_BASE_URL` (or `baseUrl`). */
export const GCS_DEFAULT_BASE_URL = 'https://storage.googleapis.com'

/** The telemetry id of this bond (`@molecule/api-` scope removed). */
export const GCS_BOND_ID = 'uploads-gcs'

/** The default deadline, in milliseconds, of a request that is not an upload or a download body. */
export const GCS_DEFAULT_REQUEST_TIMEOUT_MS = 60_000

/**
 * A non-2xx response from Cloud Storage or from Google's OAuth2 token endpoint.
 *
 * `status` is the HTTP status, `code` is Google's machine-readable reason (e.g. `notFound`,
 * `forbidden`, `invalid_grant`) when the body carried one, and `body` is the parsed error body.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the status describes OUR request to
 * Google (a 403 is a missing IAM role, a 404 a missing bucket), not the caller's request to the
 * app, so the API middleware must fall through to its generic 500 rather than echo it.
 */
export class GcsApiError extends Error {
  /** HTTP status of the response. */
  readonly status: number
  /** Google's error reason from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: GcsErrorBody | undefined

  /**
   * Builds the error from a non-2xx response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was JSON.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   */
  constructor(status: number, body: GcsErrorBody | undefined, rawBody: string) {
    const detail = body?.message ?? (rawBody.trim().slice(0, 300) || 'no response body')
    super(
      `Google Cloud Storage error ${status}${body?.reason ? ` (${body.reason})` : ''}: ${detail}`,
    )
    this.name = 'GcsApiError'
    this.status = status
    this.code = body?.reason
    this.body = body
  }
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
export const parseJson = (text: string): unknown => {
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
 * Narrows a parsed error response to {@link GcsErrorBody}. Reads both shapes Google answers
 * with: Cloud Storage's `{ error: { code, message, errors: [{ reason }] } }` and the OAuth2 token
 * endpoint's `{ error, error_description }`.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
export const toErrorBody = (parsed: unknown): GcsErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const error = parsed.error
  if (isRecord(error)) {
    const first = Array.isArray(error.errors) ? error.errors.find(isRecord) : undefined
    return {
      ...(typeof error.code === 'number' ? { code: error.code } : {}),
      ...(typeof error.message === 'string' ? { message: error.message } : {}),
      ...(first && typeof first.reason === 'string' ? { reason: first.reason } : {}),
    }
  }
  return {
    ...(typeof error === 'string' ? { reason: error } : {}),
    ...(typeof parsed.error_description === 'string' ? { message: parsed.error_description } : {}),
  }
}

/**
 * Builds the {@link GcsApiError} for a non-2xx response whose body was already read.
 * @param status - HTTP status of the response.
 * @param text - The raw response text.
 * @returns The error to throw.
 */
export const apiError = (status: number, text: string): GcsApiError =>
  new GcsApiError(status, toErrorBody(parseJson(text)), text)

/**
 * Resolves the API base URL on each call (late secrets resolution is honored), trimming any
 * trailing slash.
 * @param override - A store's own `baseUrl`, when it has one.
 * @returns The base URL without a trailing slash.
 */
export const resolveBaseUrl = (override?: string): string =>
  (override || process.env.GCS_BASE_URL || GCS_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Runs `run` with an abort signal that fires after `timeoutMs`, and stops the clock when `run`
 * settles. A download passes a `run` that resolves at the response headers, so its body is
 * never cut off; a JSON request reads its body inside `run`, so a stalled body is cut off too.
 * @param timeoutMs - The deadline in milliseconds.
 * @param run - The work, given the signal to pass to `fetch`.
 * @returns What `run` resolves.
 */
export async function withDeadline<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(
      Object.assign(new Error(`Google Cloud Storage did not answer within ${timeoutMs} ms.`), {
        name: 'TimeoutError',
      }),
    )
  }, timeoutMs)
  timer.unref()
  try {
    return await run(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Sends one request and reads its whole body, inside one deadline.
 * @param url - The request URL.
 * @param init - The request options (the signal is supplied here).
 * @param timeoutMs - The deadline in milliseconds.
 * @returns The response and its body text.
 */
export const fetchText = (
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ response: Response; text: string }> =>
  withDeadline(timeoutMs, async (signal) => {
    const response = await fetch(url, { redirect: 'error', ...init, signal })
    return { response, text: await response.text() }
  })

/**
 * Emits `bond.failure` for a failed vendor operation (best-effort, never throws), with the HTTP
 * status as class-stable detail when the failure was a {@link GcsApiError}.
 * @param operation - What the bond was doing (`'upload'`, `'get'`, `'delete'`, …).
 * @param error - The thrown value.
 */
export const reportFailure = (operation: string, error: unknown): void => {
  trackBondFailure({
    bond: GCS_BOND_ID,
    operation,
    error,
    ...(error instanceof GcsApiError ? { detail: `status ${error.status}` } : {}),
  })
}
