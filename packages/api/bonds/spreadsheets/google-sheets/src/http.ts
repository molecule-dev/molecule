/**
 * The error type, failure telemetry and the one `fetch` wrapper shared by
 * the token exchange and the Sheets API client.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

/** How long one HTTP call (token exchange or Sheets API) may take before it is aborted, in milliseconds. */
export const GOOGLE_SHEETS_TIMEOUT_MS = 15_000

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'spreadsheets-google-sheets'

/**
 * Google gave no usable answer: a non-2xx response from the Sheets API or
 * the OAuth token endpoint, a network failure or timeout, or a body that is
 * not what the endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived),
 * `code` is Google's error status (`'PERMISSION_DENIED'`, `'NOT_FOUND'`,
 * `'INVALID_ARGUMENT'`, `'RESOURCE_EXHAUSTED'`, …) or the OAuth error
 * (`'invalid_grant'`), and `reason` is the machine-readable reason Google
 * attached (`'SERVICE_DISABLED'`, `'ACCESS_TOKEN_SCOPE_INSUFFICIENT'`,
 * `'RATE_LIMIT_EXCEEDED'`, …). Deliberately NOT tagged with `statusCode` /
 * `errorKey`: the failure describes OUR request to Google, not the caller's
 * request to the app, so the API middleware must fall through to its generic
 * 500 rather than echo it.
 */
export class GoogleSheetsApiError extends Error {
  /** HTTP status of Google's response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Google's error status (or OAuth error code), when the body carried one. */
  readonly code: string | undefined
  /** Google's machine-readable error reason, when the body carried one. */
  readonly reason: string | undefined
  /** The provider operation that failed (e.g. `'readRange'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Google call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, code, reason, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Google's error status or OAuth error code, if the body carried one.
   * @param details.reason - Google's error reason, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      code?: string
      reason?: string
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'GoogleSheetsApiError'
    this.operation = details.operation
    this.status = details.status
    this.code = details.code
    this.reason = details.reason
    this.body = details.body
  }
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a non-empty string property from a parsed body.
 * @param body - The parsed body.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
export const stringOf = (body: unknown, key: string): string | undefined => {
  if (!isRecord(body)) return undefined
  const value = body[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Parses text as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw text.
 * @returns The parsed value, or `undefined` when the text is empty or not JSON.
 */
export const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller through the raw text; the parse error itself
    // can quote the input, so it is never attached.
    return undefined
  }
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never a token, a key, a
 * spreadsheet id, a range or a cell value.
 * @param name - The failure class (e.g. `GoogleSheetsHttp403`, `GoogleSheetsTokenTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: GoogleSheetsApiError): GoogleSheetsApiError => {
  const detail = [error.code, error.reason].filter(Boolean).join(' ')
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(detail ? { detail } : {}),
  })
  return error
}

/** The answer to one HTTP call. */
export interface HttpResult {
  /** HTTP status. */
  status: number
  /** Whether the status is 2xx. */
  ok: boolean
  /** The raw response text. */
  text: string
  /** The parsed JSON body; `undefined` for an empty or non-JSON body. */
  body: unknown
}

/**
 * Sends one HTTP request with a timeout, refusing redirects (so a bearer
 * token or a credential is never replayed to another host), and reads the
 * whole body.
 * @param url - The absolute URL.
 * @param init - Method, headers and body.
 * @param operation - The provider operation, for errors and telemetry.
 * @param target - `'api'` for the Sheets API, `'token'` for the OAuth token endpoint.
 * @returns The status and body of whatever response arrived.
 * @throws {GoogleSheetsApiError} When no response arrived (network failure, redirect or timeout).
 */
export async function send(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
  operation: string,
  target: 'api' | 'token',
): Promise<HttpResult> {
  const what = target === 'token' ? 'Google OAuth token request' : 'Google Sheets'
  const prefix = target === 'token' ? 'GoogleSheetsToken' : 'GoogleSheets'
  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(GOOGLE_SHEETS_TIMEOUT_MS),
    })
    const text = await response.text()
    return { status: response.status, ok: response.ok, text, body: parseJson(text) }
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? `${prefix}Timeout` : `${prefix}NetworkError`,
      new GoogleSheetsApiError(
        timedOut
          ? `${what} ${operation} timed out after ${GOOGLE_SHEETS_TIMEOUT_MS} ms`
          : `${what} ${operation} failed before a response arrived`,
        { operation, cause: error },
      ),
    )
  }
}
