/**
 * WorkOS HTTP client — configuration resolution, a thin `fetch` wrapper and
 * the bond's API error.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** WorkOS's API base URL. Override with `WORKOS_BASE_URL`. */
export const WORKOS_DEFAULT_BASE_URL = 'https://api.workos.com'

/** How long one WorkOS API call may take before it is aborted, in milliseconds. */
export const WORKOS_TIMEOUT_MS = 10_000

/** The bond id reported to `trackBondFailure`. */
const BOND_ID = 'sso-workos'

/** The human label used in "not configured" errors. */
const CAPABILITY = 'WorkOS SSO'

/**
 * WorkOS gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not the expected object.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is WorkOS's error code when the body carried one (`code` on API errors,
 * `error` on the token endpoint — e.g. `'invalid_grant'` for an expired,
 * reused or foreign authorization code, `'invalid_client'` for a wrong API
 * key), and `body` is the parsed response body. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: WorkOS's status describes OUR request to WorkOS,
 * not the caller's request to the app, so the API middleware must fall
 * through to its generic 500 rather than echo it.
 */
export class WorkOSApiError extends Error {
  /** HTTP status of the WorkOS response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** WorkOS's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a WorkOS call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The response status, error code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - WorkOS's error code, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'WorkOSApiError'
    this.status = details.status
    this.code = details.code
    this.body = details.body
  }
}

/** The bond operations that call WorkOS (the `operation` reported to telemetry). */
export type WorkOSOperation = 'exchangeCode' | 'listConnections' | 'getConnection'

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a non-null object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a non-empty string property from a parsed body.
 * @param record - The parsed JSON object.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
export const stringOf = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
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
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 * @throws {Error} If `WORKOS_BASE_URL` is set to something that is not an
 *   absolute `http(s)` URL.
 */
export const resolveBaseUrl = (): string => {
  const raw = (process.env.WORKOS_BASE_URL || WORKOS_DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  let protocol: string | undefined
  try {
    protocol = new URL(raw).protocol
  } catch (_error) {
    // Intentional: reported below as a configuration error naming the variable.
    protocol = undefined
  }
  if (protocol !== 'https:' && protocol !== 'http:') {
    throw new Error(
      `WORKOS_BASE_URL must be an absolute http(s) URL such as ${WORKOS_DEFAULT_BASE_URL}; ` +
        `got "${raw}". Fix or unset it in api/.env.`,
    )
  }
  return raw
}

/**
 * Reads `WORKOS_CLIENT_ID` on each call.
 * @returns The client ID.
 * @throws {Error} A tagged config-missing error (503) when it is not set.
 */
export const requireClientId = (): string => {
  const clientId = process.env.WORKOS_CLIENT_ID
  if (!clientId) throw configNotConfiguredError('WORKOS_CLIENT_ID', CAPABILITY)
  return clientId
}

/**
 * Reads `WORKOS_API_KEY` on each call.
 * @returns The API key.
 * @throws {Error} A tagged config-missing error (503) when it is not set.
 */
export const requireApiKey = (): string => {
  const apiKey = process.env.WORKOS_API_KEY
  if (!apiKey) throw configNotConfiguredError('WORKOS_API_KEY', CAPABILITY)
  return apiKey
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported (the failure class and WorkOS's error
 * code) — never an authorization code, token, key or profile.
 * @param operation - The bond operation that failed.
 * @param name - The failure class (e.g. `WorkOSHttp401`, `WorkOSTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (
  operation: WorkOSOperation,
  name: string,
  error: WorkOSApiError,
): WorkOSApiError => {
  trackBondFailure({
    bond: BOND_ID,
    operation,
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Builds (and reports) the error for a 2xx response whose body is not the
 * object the operation expects.
 * @param operation - The bond operation.
 * @param status - The HTTP status of the response.
 * @param body - The parsed body.
 * @returns The error to throw.
 */
export const invalidResponse = (
  operation: WorkOSOperation,
  status: number,
  body: unknown,
): WorkOSApiError =>
  failure(
    operation,
    'WorkOSInvalidResponse',
    new WorkOSApiError(`WorkOS ${operation} returned a body the bond could not read`, {
      status,
      body,
    }),
  )

/** One call to the WorkOS API. */
export interface WorkOSRequest {
  /** The bond operation (for errors and telemetry). */
  operation: WorkOSOperation
  /** The HTTP method. */
  method: 'GET' | 'POST'
  /** The path below the base URL, starting with `/` (already URL-encoded). */
  path: string
  /** Query parameters to append. */
  query?: URLSearchParams
  /** A form-encoded request body. */
  form?: URLSearchParams
  /** Sends `Authorization: Bearer <WORKOS_API_KEY>` when set. */
  apiKey?: string
  /** Resolve `{ status: 404, body }` instead of throwing on HTTP 404. */
  allowNotFound?: boolean
  /**
   * WorkOS error codes that describe the END USER's request rather than a
   * fault (an expired authorization code): still thrown, but not reported
   * to bond telemetry.
   */
  expectedErrorCodes?: readonly string[]
}

/**
 * Calls the WorkOS API and returns the parsed JSON body of a 2xx response.
 *
 * Every request uses `redirect: 'error'` (a redirect never carries the API
 * key or client secret anywhere else) and a {@link WORKOS_TIMEOUT_MS} timeout.
 *
 * @param request - The call to make.
 * @returns The HTTP status and the parsed JSON body (a non-JSON body as its
 *   first 500 characters; `undefined` when empty).
 * @throws {WorkOSApiError} On a non-2xx response (other than an allowed 404),
 *   a network failure or a timeout.
 */
export async function workosRequest(
  request: WorkOSRequest,
): Promise<{ status: number; body: unknown }> {
  const url = new URL(`${resolveBaseUrl()}${request.path}`)
  if (request.query) url.search = request.query.toString()

  const headers: Record<string, string> = { Accept: 'application/json' }
  if (request.apiKey) headers.Authorization = `Bearer ${request.apiKey}`
  if (request.form) headers['Content-Type'] = 'application/x-www-form-urlencoded'

  let response: Response
  let text: string
  try {
    response = await fetch(url.toString(), {
      method: request.method,
      redirect: 'error',
      headers,
      ...(request.form ? { body: request.form.toString() } : {}),
      signal: AbortSignal.timeout(WORKOS_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      request.operation,
      timedOut ? 'WorkOSTimeout' : 'WorkOSNetworkError',
      new WorkOSApiError(
        timedOut
          ? `WorkOS ${request.operation} timed out after ${WORKOS_TIMEOUT_MS} ms`
          : `WorkOS ${request.operation} request failed before a response arrived`,
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  // A non-JSON body is kept as its first 500 characters, for diagnosis.
  const body = parsed ?? (text.slice(0, 500) || undefined)

  if (response.ok || (request.allowNotFound && response.status === 404)) {
    return { status: response.status, body }
  }

  // API endpoints answer `{ code, message }`; the token endpoint answers the
  // OAuth shape `{ error, error_description }`. The description is kept in
  // `body` only: it can quote the authorization code back.
  const code = isRecord(parsed)
    ? (stringOf(parsed, 'code') ?? stringOf(parsed, 'error'))
    : undefined
  const error = new WorkOSApiError(
    `WorkOS ${request.operation} failed: HTTP ${response.status}${code ? ` (${code})` : ''}`,
    { status: response.status, code, body },
  )
  if (code && request.expectedErrorCodes?.includes(code)) throw error
  throw failure(request.operation, `WorkOSHttp${response.status}`, error)
}
