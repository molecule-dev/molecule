/**
 * Klaviyo HTTP client — a thin `fetch` wrapper around the Klaviyo REST API
 * (JSON:API, revision `2024-10-15`).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** Klaviyo's API root. Override with `KLAVIYO_BASE_URL`. */
export const KLAVIYO_DEFAULT_BASE_URL = 'https://a.klaviyo.com/api'

/** The Klaviyo API revision every request pins (the `revision` header). */
export const KLAVIYO_REVISION = '2024-10-15'

/** How long one Klaviyo API call may take before it is aborted, in milliseconds. */
export const KLAVIYO_TIMEOUT_MS = 15_000

/** Klaviyo's JSON:API media type, sent as `Accept` and (with a body) `Content-Type`. */
const JSON_API = 'application/vnd.api+json'

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'email-marketing-klaviyo'

/**
 * A key that can go into an HTTP header: printable ASCII without spaces.
 * Anything else (a pasted line break, a space) is refused as a config error
 * instead of surfacing as a confusing network failure.
 */
const HEADER_SAFE = /^[\x21-\x7e]+$/

/**
 * Klaviyo gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived); `code`,
 * `title`, `detail` and `errorId` come from the first entry of Klaviyo's
 * JSON:API `errors` array (`errorId` is the id Klaviyo support asks for), and
 * `retryAfter` is the `Retry-After` header of a 429, in seconds.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to Klaviyo, not the caller's request to the app, so
 * the API middleware must fall through to its generic 500 rather than echo it.
 */
export class KlaviyoApiError extends Error {
  /** HTTP status of the Klaviyo response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Klaviyo's error code (e.g. `'invalid'`, `'not_authenticated'`, `'throttled'`). */
  readonly code: string | undefined
  /** Klaviyo's error title, when the body carried one. */
  readonly title: string | undefined
  /** Klaviyo's error detail, when the body carried one. */
  readonly detail: string | undefined
  /** Klaviyo's error id, when the body carried one. */
  readonly errorId: string | undefined
  /** Seconds to wait before retrying, from a 429's `Retry-After` header. */
  readonly retryAfter: number | undefined
  /** The provider operation that failed (e.g. `'upsertContact'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Klaviyo call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, error fields, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Klaviyo's error code, if the body carried one.
   * @param details.title - Klaviyo's error title, if the body carried one.
   * @param details.detail - Klaviyo's error detail, if the body carried one.
   * @param details.errorId - Klaviyo's error id, if the body carried one.
   * @param details.retryAfter - Seconds from the `Retry-After` header, if one was sent.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      code?: string
      title?: string
      detail?: string
      errorId?: string
      retryAfter?: number
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'KlaviyoApiError'
    this.operation = details.operation
    this.status = details.status
    this.code = details.code
    this.title = details.title
    this.detail = details.detail
    this.errorId = details.errorId
    this.retryAfter = details.retryAfter
    this.body = details.body
  }
}

/** One Klaviyo API call. */
export interface KlaviyoRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PATCH'
  /** The path below the API root (`…/api`), starting with `/`, with every segment already encoded. */
  path: string
  /** Query parameters (e.g. `filter`, `additional-fields[profile]`); `undefined` values are left out. */
  query?: Record<string, string | undefined>
  /** JSON:API request body. */
  body?: unknown
  /**
   * Non-2xx statuses handed back to the caller instead of thrown (e.g. `404`
   * for a deletion of a profile that is already gone).
   */
  accept?: readonly number[]
}

/** The answer to one Klaviyo API call. */
export interface KlaviyoResponse {
  /** HTTP status. */
  status: number
  /** The parsed JSON body; `undefined` for an empty body (e.g. a 202 job). */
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
 * Whether a string contains an ASCII control character (U+0000–U+001F or U+007F).
 * @param value - The string.
 * @returns `true` when one is present.
 */
export const hasControlCharacter = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * Quotes a value for Klaviyo's `filter` query syntax (`equals(email,"…")`).
 *
 * The value becomes ONE string literal: backslashes and double quotes are
 * escaped, so caller data can never close the literal and add a filter
 * clause (`a"),equals(id,"…` stays a single email). Control characters have
 * no escape in the filter syntax and are refused.
 * @param value - The raw value.
 * @returns The double-quoted, escaped literal.
 * @throws {TypeError} When the value contains a control character.
 */
export const filterString = (value: string): string => {
  if (hasControlCharacter(value)) {
    throw new TypeError('A Klaviyo filter value cannot contain control characters')
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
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
 * Reads a non-empty string property from an object.
 * @param value - The object.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
export const stringOf = (value: unknown, key: string): string | undefined => {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

/**
 * Reads the API key from the environment on each call (late secrets
 * resolution is honored).
 * @returns The API key.
 * @throws {Error} A tagged config error when `KLAVIYO_API_KEY` is missing or cannot be sent.
 */
export const requireApiKey = (): string => {
  const apiKey = process.env.KLAVIYO_API_KEY
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every call failing with Klaviyo's 401.
    throw configNotConfiguredError('KLAVIYO_API_KEY', 'Email marketing')
  }
  if (!HEADER_SAFE.test(apiKey)) {
    // Same tag as a missing key: the bond is not usable until the key is fixed.
    throw Object.assign(
      new Error(
        'KLAVIYO_API_KEY contains spaces, line breaks or other characters an API key cannot ' +
          'have — Email marketing is disabled. Copy the private key (pk_…) again from ' +
          'Klaviyo → Settings → API keys.',
      ),
      { statusCode: 503, errorKey: 'config.notConfigured' },
    )
  }
  return apiKey
}

/**
 * Resolves the API root from the environment on each call, trimming any
 * trailing slash.
 * @returns The API root without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.KLAVIYO_BASE_URL || KLAVIYO_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Reads a `Retry-After` header given in seconds.
 * @param response - The response.
 * @returns The seconds, or `undefined` when the header is absent or not a number.
 */
const retryAfterOf = (response: Response): number | undefined => {
  const header = response.headers.get('retry-after')
  if (header === null || header.trim() === '') return undefined
  const seconds = Number(header)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — the failure class and Klaviyo's
 * error code — never the key, an email, a property value or Klaviyo's
 * free-text detail (which can echo the request).
 * @param name - The failure class (e.g. `KlaviyoHttp429`, `KlaviyoTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: KlaviyoApiError): KlaviyoApiError => {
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
  response: KlaviyoResponse,
  what: string,
): KlaviyoApiError =>
  failure(
    'KlaviyoInvalidResponse',
    new KlaviyoApiError(`Klaviyo ${operation} returned a body that is not ${what}`, {
      operation,
      status: response.status,
      body: response.body,
    }),
  )

/**
 * Calls the Klaviyo API.
 *
 * The environment is read INSIDE the call — never at import time — so a
 * `KLAVIYO_API_KEY` / `KLAVIYO_BASE_URL` resolved into `process.env` after
 * this module is imported is the value used on the next call. Authenticates
 * with `Authorization: Klaviyo-API-Key <key>` and pins the API `revision`.
 * Redirects are refused (`redirect: 'error'`) so the key is never replayed
 * to another host.
 *
 * @param request - The method, path, query, body and accepted non-2xx statuses.
 * @returns The status and parsed body of a 2xx (or accepted) response.
 * @throws {Error} A tagged config error when `KLAVIYO_API_KEY` is missing or malformed.
 * @throws {TypeError} When the body cannot be serialized to JSON (e.g. a bigint).
 * @throws {KlaviyoApiError} For any other non-2xx response, a network failure or a timeout.
 */
export async function klaviyoRequest(request: KlaviyoRequest): Promise<KlaviyoResponse> {
  const apiKey = requireApiKey()

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) query.set(key, value)
  }
  const search = query.toString()
  const url = `${resolveBaseUrl()}${request.path}${search ? `?${search}` : ''}`

  const headers: Record<string, string> = {
    Accept: JSON_API,
    Authorization: `Klaviyo-API-Key ${apiKey}`,
    revision: KLAVIYO_REVISION,
  }
  // Serialized before the request so a bad body is the caller's TypeError,
  // never reported as a network failure.
  const body = request.body === undefined ? undefined : JSON.stringify(request.body)
  if (body !== undefined) headers['Content-Type'] = JSON_API

  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method: request.method,
      redirect: 'error',
      headers,
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(KLAVIYO_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'KlaviyoTimeout' : 'KlaviyoNetworkError',
      new KlaviyoApiError(
        timedOut
          ? `Klaviyo ${request.operation} timed out after ${KLAVIYO_TIMEOUT_MS} ms`
          : `Klaviyo ${request.operation} request failed before a response arrived`,
        { operation: request.operation, cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  if (response.ok || request.accept?.includes(response.status)) {
    return { status: response.status, body: parsed }
  }

  const first =
    isRecord(parsed) && Array.isArray(parsed.errors) && isRecord(parsed.errors[0])
      ? parsed.errors[0]
      : undefined
  const title = stringOf(first, 'title')
  const detail = stringOf(first, 'detail')
  throw failure(
    `KlaviyoHttp${response.status}`,
    new KlaviyoApiError(
      `Klaviyo API error ${response.status}${title ? ` (${title})` : ''} during ` +
        `${request.operation}${detail ? `: ${detail.slice(0, 300)}` : ''}`,
      {
        operation: request.operation,
        status: response.status,
        code: stringOf(first, 'code'),
        title,
        detail,
        errorId: stringOf(first, 'id'),
        retryAfter: retryAfterOf(response),
        body: parsed ?? (text.slice(0, 500) || undefined),
      },
    ),
  )
}
