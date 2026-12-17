/**
 * Cal.com HTTP client — a thin `fetch` wrapper around the Cal.com API v2.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** Cal.com's API v2 base URL. Override with `CALCOM_BASE_URL` (include the `/v2` path). */
export const CALCOM_DEFAULT_BASE_URL = 'https://api.cal.com/v2'

/** How long one Cal.com API call may take before it is aborted, in milliseconds. */
export const CALCOM_TIMEOUT_MS = 15_000

/**
 * The `cal-api-version` header each endpoint family is pinned to. Cal.com
 * versions every endpoint family separately, and a version an endpoint does
 * not know silently routes to its OLDEST implementation, whose responses have
 * a different shape — so each family sends its own:
 *
 * - `bookings` — `2024-08-13` (`BookingOutput_2024_08_13`, the booking shape
 *   Cal.com still returns today).
 * - `slots` — `2024-09-04` (date-keyed slots with `format=range`).
 * - `eventTypes` — `2026-06-12`. Event types never had a `2024-08-13`
 *   version; sending it returns the legacy event-type listing.
 */
export const CALCOM_API_VERSIONS = {
  bookings: '2024-08-13',
  slots: '2024-09-04',
  eventTypes: '2026-06-12',
} as const

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'scheduling-calcom'

/**
 * Cal.com gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived) and
 * `code` is Cal.com's error code from the body when it carried one (e.g.
 * `BadRequestException`, `NotFoundException`, `ConflictException`).
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to Cal.com, not the caller's request to the app, so
 * the API middleware must fall through to its generic 500 rather than echo it.
 */
export class CalcomApiError extends Error {
  /** HTTP status of the Cal.com response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Cal.com's error code from the body (`error.code`), when present. */
  readonly code: string | undefined
  /** The provider operation that failed (e.g. `'createBooking'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Cal.com call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, code, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Cal.com's error code, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      code?: string
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'CalcomApiError'
    this.operation = details.operation
    this.status = details.status
    this.code = details.code
    this.body = details.body
  }
}

/** One Cal.com API call. */
export interface CalcomRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST'
  /** The path below the base URL, starting with `/`, with every segment already encoded. */
  path: string
  /** The `cal-api-version` header for this endpoint (one of {@link CALCOM_API_VERSIONS}). */
  apiVersion: string
  /** Query parameters; `undefined` values are left out. */
  query?: Record<string, string | undefined>
  /** JSON request body. */
  body?: unknown
  /**
   * Non-2xx statuses handed back to the caller instead of thrown (e.g. `404`
   * for a getter that resolves `null`). The caller reports them itself when
   * they turn out to be failures (see {@link httpError}).
   */
  accept?: readonly number[]
}

/** The answer to one Cal.com API call. */
export interface CalcomResponse {
  /** HTTP status. */
  status: number
  /** The parsed JSON body; `undefined` for an empty or non-JSON body. */
  body: unknown
  /** The raw response text (kept so an accepted status can still become an error). */
  text: string
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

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
 * Reads a non-empty string property from an object.
 * @param value - The object.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
const stringOf = (value: unknown, key: string): string | undefined => {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.CALCOM_BASE_URL || CALCOM_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the API key, an attendee's
 * details or Cal.com's message text.
 * @param name - The failure class (e.g. `CalcomHttp429`, `CalcomTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: CalcomApiError): CalcomApiError => {
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Builds (and reports) the error for a 2xx response whose body is not what
 * the endpoint documents.
 * @param operation - The provider operation.
 * @param response - The response that could not be read.
 * @param what - What the body should have been (for the message).
 * @returns The error to throw.
 */
export const invalidResponse = (
  operation: string,
  response: Pick<CalcomResponse, 'status' | 'body'>,
  what: string,
): CalcomApiError =>
  failure(
    'CalcomInvalidResponse',
    new CalcomApiError(`Cal.com ${operation} returned a body that is not ${what}`, {
      operation,
      status: response.status,
      body: response.body,
    }),
  )

/**
 * Builds (and reports) the error for a non-2xx Cal.com response. Cal.com's
 * error body is `{ status: 'error', error: { code, message, details } }`.
 * @param operation - The provider operation.
 * @param response - The non-2xx response.
 * @returns The error to throw.
 */
export const httpError = (operation: string, response: CalcomResponse): CalcomApiError => {
  const detail = isRecord(response.body) ? response.body.error : undefined
  const code = stringOf(detail, 'code')
  const calcomMessage = stringOf(detail, 'message') ?? stringOf(response.body, 'message')
  return failure(
    `CalcomHttp${response.status}`,
    new CalcomApiError(
      `Cal.com API error ${response.status}${code ? ` (${code})` : ''} during ${operation}` +
        `${calcomMessage ? `: ${calcomMessage.slice(0, 300)}` : ''}`,
      {
        operation,
        status: response.status,
        code,
        body: response.body ?? (response.text.slice(0, 500) || undefined),
      },
    ),
  )
}

/**
 * Calls the Cal.com API v2.
 *
 * The environment is read INSIDE the call — never at import time — so a
 * `CALCOM_API_KEY` / `CALCOM_BASE_URL` resolved into `process.env` after this
 * module is imported is the value used on the next call. Redirects are
 * refused (`redirect: 'error'`) so the bearer key is never replayed to
 * another host.
 *
 * @param request - The method, path, API version, query, body and accepted non-2xx statuses.
 * @returns The status, parsed body and raw text of a 2xx (or accepted) response.
 * @throws {Error} A tagged config-missing error when `CALCOM_API_KEY` is not set.
 * @throws {CalcomApiError} For any other non-2xx response, a network failure or a timeout.
 */
export async function calcomRequest(request: CalcomRequest): Promise<CalcomResponse> {
  const apiKey = process.env.CALCOM_API_KEY
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every call failing with Cal.com's 401.
    throw configNotConfiguredError('CALCOM_API_KEY', 'Scheduling')
  }

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) query.set(key, value)
  }
  const search = query.toString()
  const url = `${resolveBaseUrl()}${request.path}${search ? `?${search}` : ''}`

  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${apiKey}`,
    'cal-api-version': request.apiVersion,
  }
  if (request.body !== undefined) headers['Content-Type'] = 'application/json'

  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method: request.method,
      redirect: 'error',
      headers,
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: AbortSignal.timeout(CALCOM_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'CalcomTimeout' : 'CalcomNetworkError',
      new CalcomApiError(
        timedOut
          ? `Cal.com ${request.operation} timed out after ${CALCOM_TIMEOUT_MS} ms`
          : `Cal.com ${request.operation} request failed before a response arrived`,
        { operation: request.operation, cause: error },
      ),
    )
  }

  const result: CalcomResponse = { status: response.status, body: parseJson(text), text }
  if (response.ok || request.accept?.includes(response.status)) return result
  throw httpError(request.operation, result)
}

/**
 * Reads the `data` field of a successful Cal.com response
 * (`{ status: 'success', data }`).
 * @param operation - The provider operation.
 * @param response - The 2xx response.
 * @returns The `data` value.
 * @throws {CalcomApiError} When the body has no `data` field.
 */
export const dataOf = (operation: string, response: CalcomResponse): unknown => {
  if (!isRecord(response.body) || !('data' in response.body)) {
    throw invalidResponse(operation, response, 'a Cal.com { status, data } envelope')
  }
  return response.body.data
}
