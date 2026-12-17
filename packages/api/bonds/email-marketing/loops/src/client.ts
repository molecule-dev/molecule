/**
 * Loops HTTP client — a thin `fetch` wrapper around the Loops REST API v1.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** Loops' API root. Override with `LOOPS_BASE_URL`. */
export const LOOPS_DEFAULT_BASE_URL = 'https://app.loops.so/api/v1'

/** How long one Loops API call may take before it is aborted, in milliseconds. */
export const LOOPS_TIMEOUT_MS = 15_000

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'email-marketing-loops'

/**
 * Loops gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived) and
 * `loopsMessage` the `message` of Loops' `{ success: false, message }` body.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to Loops, not the caller's request to the app, so
 * the API middleware must fall through to its generic 500 rather than echo it.
 */
export class LoopsApiError extends Error {
  /** HTTP status of the Loops response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Loops' error message from the body, when present. */
  readonly loopsMessage: string | undefined
  /** The provider operation that failed (e.g. `'upsertContact'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Loops call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, message, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.loopsMessage - Loops' error message, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      loopsMessage?: string
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'LoopsApiError'
    this.operation = details.operation
    this.status = details.status
    this.loopsMessage = details.loopsMessage
    this.body = details.body
  }
}

/** One Loops API call. */
export interface LoopsRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PUT'
  /** The path below the API root (`…/api/v1`), starting with `/`. */
  path: string
  /** Query parameters; `undefined` values are left out. */
  query?: Record<string, string | undefined>
  /** JSON request body. */
  body?: unknown
  /** Extra request headers (e.g. `Idempotency-Key`). */
  headers?: Record<string, string>
  /**
   * Non-2xx statuses handed back to the caller instead of thrown (e.g. `404`
   * for a delete that finds nothing).
   */
  accept?: readonly number[]
}

/** The answer to one Loops API call. */
export interface LoopsResponse {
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
 * Resolves the API root from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The API root without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.LOOPS_BASE_URL || LOOPS_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only the class is reported — never the key, an email, a property value or
 * Loops' free-text message.
 * @param name - The failure class (e.g. `LoopsHttp429`, `LoopsTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: LoopsApiError): LoopsApiError => {
  trackBondFailure({ bond: TELEMETRY_BOND, operation: error.operation, error: { name } })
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
  response: LoopsResponse,
  what: string,
): LoopsApiError =>
  failure(
    'LoopsInvalidResponse',
    new LoopsApiError(`Loops ${operation} returned a body that is not ${what}`, {
      operation,
      status: response.status,
      body: response.body,
    }),
  )

/**
 * Calls the Loops API.
 *
 * The environment is read INSIDE the call — never at import time — so a
 * `LOOPS_API_KEY` / `LOOPS_BASE_URL` resolved into `process.env` after this
 * module is imported is the value used on the next call. Redirects are
 * refused (`redirect: 'error'`) so the bearer key is never replayed to
 * another host.
 *
 * @param request - The method, path, query, body, headers and accepted non-2xx statuses.
 * @returns The status and parsed body of a 2xx (or accepted) response.
 * @throws {Error} A tagged config-missing error when `LOOPS_API_KEY` is not set.
 * @throws {LoopsApiError} For any other non-2xx response, a network failure or a timeout.
 */
export async function loopsRequest(request: LoopsRequest): Promise<LoopsResponse> {
  const apiKey = process.env.LOOPS_API_KEY
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every call failing with Loops' 401.
    throw configNotConfiguredError('LOOPS_API_KEY', 'Email marketing')
  }

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) query.set(key, value)
  }
  const search = query.toString()
  const url = `${resolveBaseUrl()}${request.path}${search ? `?${search}` : ''}`

  const headers: Record<string, string> = {
    ...request.headers,
    Accept: 'application/json',
    Authorization: `Bearer ${apiKey}`,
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
      signal: AbortSignal.timeout(LOOPS_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'LoopsTimeout' : 'LoopsNetworkError',
      new LoopsApiError(
        timedOut
          ? `Loops ${request.operation} timed out after ${LOOPS_TIMEOUT_MS} ms`
          : `Loops ${request.operation} request failed before a response arrived`,
        { operation: request.operation, cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  if (response.ok || request.accept?.includes(response.status)) {
    return { status: response.status, body: parsed }
  }

  const loopsMessage =
    isRecord(parsed) && typeof parsed.message === 'string' && parsed.message !== ''
      ? parsed.message
      : undefined
  throw failure(
    `LoopsHttp${response.status}`,
    new LoopsApiError(
      `Loops API error ${response.status} during ${request.operation}` +
        (loopsMessage ? `: ${loopsMessage.slice(0, 300)}` : ''),
      {
        operation: request.operation,
        status: response.status,
        loopsMessage,
        body: parsed ?? (text.slice(0, 500) || undefined),
      },
    ),
  )
}
