/**
 * Intercom HTTP client — a thin `fetch` wrapper around the REST API (v2.11).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** Intercom's API base URL (US hosting). Override with `INTERCOM_BASE_URL`. */
export const INTERCOM_DEFAULT_BASE_URL = 'https://api.intercom.io'

/** The Intercom REST API version every call pins with the `Intercom-Version` header. */
export const INTERCOM_API_VERSION = '2.11'

/** How long one Intercom API call may take before it is aborted, in milliseconds. */
export const INTERCOM_TIMEOUT_MS = 15_000

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'support-intercom'

/**
 * Intercom gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is the first error code of Intercom's `error.list` body (e.g.
 * `'unauthorized'`, `'not_found'`, `'parameter_invalid'`, `'conflict'`,
 * `'rate_limit_exceeded'`), and `requestId` is the id Intercom support asks
 * for. Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to Intercom, not the caller's request to the app, so
 * the API middleware must fall through to its generic 500 rather than echo it.
 */
export class IntercomApiError extends Error {
  /** HTTP status of the Intercom response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** The first error code from Intercom's `error.list` body, when present. */
  readonly code: string | undefined
  /** Intercom's request id for the failed call, when present. */
  readonly requestId: string | undefined
  /** The provider operation that failed (e.g. `'createConversation'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for an Intercom call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, code, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Intercom's first error code, if the body carried one.
   * @param details.requestId - Intercom's request id, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      code?: string
      requestId?: string
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'IntercomApiError'
    this.operation = details.operation
    this.status = details.status
    this.code = details.code
    this.requestId = details.requestId
    this.body = details.body
  }
}

/** One Intercom API call. */
export interface IntercomRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** The path below the base URL, starting with `/`, with every segment already encoded. */
  path: string
  /** Query parameters; `undefined` values are left out. */
  query?: Record<string, string | undefined>
  /** JSON request body. */
  body?: unknown
  /**
   * Non-2xx statuses handed back to the caller instead of thrown (e.g. `404`
   * for a getter that resolves `null`).
   */
  accept?: readonly number[]
}

/** The answer to one Intercom API call. */
export interface IntercomResponse {
  /** HTTP status. */
  status: number
  /** The parsed JSON body; `undefined` for an empty body. */
  body: unknown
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
 * Reads a non-empty string property from a parsed body.
 * @param body - The parsed body.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
const stringOf = (body: unknown, key: string): string | undefined => {
  if (!isRecord(body)) return undefined
  const value = body[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Reads the first entry of Intercom's `error.list` body.
 * @param body - The parsed body.
 * @returns The first error's code and message (each may be absent).
 */
export const firstError = (body: unknown): { code?: string; message?: string } => {
  const errors = isRecord(body) ? body.errors : undefined
  const first: unknown = Array.isArray(errors) ? errors[0] : undefined
  return { code: stringOf(first, 'code'), message: stringOf(first, 'message') }
}

/**
 * Reads Intercom's request id from an error body.
 * @param body - The parsed body.
 * @returns The request id, or `undefined` when absent.
 */
export const requestIdOf = (body: unknown): string | undefined => stringOf(body, 'request_id')

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 */
export const resolveBaseUrl = (): string =>
  (process.env.INTERCOM_BASE_URL || INTERCOM_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the token, a message body or
 * an email.
 * @param name - The failure class (e.g. `IntercomHttp429`, `IntercomTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: IntercomApiError): IntercomApiError => {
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
  response: IntercomResponse,
  what: string,
): IntercomApiError =>
  failure(
    'IntercomInvalidResponse',
    new IntercomApiError(`Intercom ${operation} returned a body that is not ${what}`, {
      operation,
      status: response.status,
      body: response.body,
    }),
  )

/**
 * Calls the Intercom REST API.
 *
 * The environment is read INSIDE the call — never at import time — so an
 * `INTERCOM_ACCESS_TOKEN` / `INTERCOM_BASE_URL` resolved into `process.env`
 * after this module is imported is the value used on the next call. Every
 * call pins `Intercom-Version: 2.11`. Redirects are refused
 * (`redirect: 'error'`) so the bearer token is never replayed to another host.
 *
 * @param request - The method, path, query, body and accepted non-2xx statuses.
 * @returns The status and parsed body of a 2xx (or accepted) response.
 * @throws {Error} A tagged config-missing error when `INTERCOM_ACCESS_TOKEN` is not set.
 * @throws {IntercomApiError} For any other non-2xx response, a network failure or a timeout.
 */
export async function intercomRequest(request: IntercomRequest): Promise<IntercomResponse> {
  const token = process.env.INTERCOM_ACCESS_TOKEN
  if (!token) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every call failing with Intercom's 401.
    throw configNotConfiguredError('INTERCOM_ACCESS_TOKEN', 'Support')
  }

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) query.set(key, value)
  }
  const search = query.toString()
  const url = `${resolveBaseUrl()}${request.path}${search ? `?${search}` : ''}`

  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    'Intercom-Version': INTERCOM_API_VERSION,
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
      signal: AbortSignal.timeout(INTERCOM_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'IntercomTimeout' : 'IntercomNetworkError',
      new IntercomApiError(
        timedOut
          ? `Intercom ${request.operation} timed out after ${INTERCOM_TIMEOUT_MS} ms`
          : `Intercom ${request.operation} request failed before a response arrived`,
        { operation: request.operation, cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  if (response.ok || request.accept?.includes(response.status)) {
    return { status: response.status, body: parsed }
  }

  const { code, message } = firstError(parsed)
  throw failure(
    `IntercomHttp${response.status}`,
    new IntercomApiError(
      `Intercom API error ${response.status}${code ? ` (${code})` : ''} during ` +
        `${request.operation}${message ? `: ${message.slice(0, 300)}` : ''}`,
      {
        operation: request.operation,
        status: response.status,
        code,
        requestId: requestIdOf(parsed),
        body: parsed ?? (text.slice(0, 500) || undefined),
      },
    ),
  )
}
