/**
 * Xero HTTP client — a thin `fetch` wrapper around the Accounting API v2.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { isGuid, isRecord, stringOf } from './values.js'

/** Xero's Accounting API base URL. Override with `XERO_BASE_URL`. */
export const XERO_DEFAULT_BASE_URL = 'https://api.xero.com/api.xro/2.0'

/** How long one Xero API call may take before it is aborted, in milliseconds. */
export const XERO_TIMEOUT_MS = 15_000

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'accounting-xero'

/** How many validation messages an error message quotes. */
const MAX_QUOTED_VALIDATION_ERRORS = 5

/**
 * Where the Xero access token comes from: a fixed token, or a function that
 * returns the current one (Xero tokens expire 30 minutes after issue, so an
 * app that refreshes them passes a function reading its token store).
 */
export type XeroAccessTokenSource = string | (() => string | Promise<string>)

/**
 * Credentials that take precedence over the environment. Anything not set
 * here is read from `XERO_ACCESS_TOKEN` / `XERO_TENANT_ID` on each call.
 */
export interface XeroCredentials {
  /** The access token, or a function returning the current one. */
  accessToken?: XeroAccessTokenSource
  /** The organisation's tenant id (a GUID). */
  tenantId?: string
}

/**
 * Xero gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `type`
 * is Xero's error type (e.g. `ValidationException`, `Unauthorized`), and
 * `validationErrors` lists Xero's validation messages. On a rate limit
 * (429), `retryAfterSeconds` and `rateLimitProblem` (`'minute'`, `'day'`,
 * `'appminute'`) say how long to wait. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: the failure describes OUR request to Xero, not
 * the caller's request to the app, so the API middleware must fall through
 * to its generic 500 rather than echo it.
 */
export class XeroApiError extends Error {
  /** HTTP status of the Xero response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Xero's error type from the body (e.g. `ValidationException`), when present. */
  readonly type: string | undefined
  /** Xero's validation messages, in order; empty when there were none. */
  readonly validationErrors: string[]
  /** Seconds Xero asked to wait before retrying (the `Retry-After` header), when sent. */
  readonly retryAfterSeconds: number | undefined
  /** Which Xero rate limit was hit (the `X-Rate-Limit-Problem` header), when sent. */
  readonly rateLimitProblem: string | undefined
  /** The provider operation that failed (e.g. `'createInvoice'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Xero call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, type, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.type - Xero's error type, if the body carried one.
   * @param details.validationErrors - Xero's validation messages, if any.
   * @param details.retryAfterSeconds - The `Retry-After` header, in seconds.
   * @param details.rateLimitProblem - The `X-Rate-Limit-Problem` header.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      type?: string
      validationErrors?: string[]
      retryAfterSeconds?: number
      rateLimitProblem?: string
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'XeroApiError'
    this.operation = details.operation
    this.status = details.status
    this.type = details.type
    this.validationErrors = details.validationErrors ?? []
    this.retryAfterSeconds = details.retryAfterSeconds
    this.rateLimitProblem = details.rateLimitProblem
    this.body = details.body
  }
}

/** One Xero API call. */
export interface XeroRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method: `PUT` creates, `POST` creates or updates. */
  method: 'GET' | 'POST' | 'PUT'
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

/** The answer to one Xero API call. */
export interface XeroResponse {
  /** HTTP status. */
  status: number
  /** The parsed JSON body; `undefined` for an empty or non-JSON body. */
  body: unknown
  /** The response headers. */
  headers: Headers
}

/** What to do next, appended to the message of the statuses that have one clear fix. */
const STATUS_HINTS: Record<number, string> = {
  401:
    ' — Xero access tokens expire 30 minutes after they are issued: refresh it with the ' +
    'refresh_token grant and pass the new one (XERO_ACCESS_TOKEN is read on every call, or use ' +
    'createProvider({ accessToken: () => currentToken }))',
  403:
    ' — the token lacks a scope this call needs (accounting.contacts, accounting.transactions, ' +
    'accounting.settings.read), or XERO_TENANT_ID is not an organisation this token is connected to',
  429: ' — Xero rate limit (60 calls a minute and 5,000 a day per organisation): wait retryAfterSeconds, then retry',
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
 * Collects every validation message in a Xero error body into `found`.
 * @param value - The parsed body (or a part of it).
 * @param found - The messages collected so far.
 * @param depth - How deep the walk is, to bound it.
 */
const collectValidationErrors = (value: unknown, found: string[], depth: number): void => {
  if (depth > 6) return
  if (Array.isArray(value)) {
    for (const item of value) collectValidationErrors(item, found, depth + 1)
    return
  }
  if (!isRecord(value)) return
  for (const [key, child] of Object.entries(value)) {
    if (key === 'ValidationErrors' && Array.isArray(child)) {
      for (const entry of child) {
        const message = stringOf(entry, 'Message')
        if (message && !found.includes(message)) found.push(message)
      }
    } else if (typeof child === 'object' && child !== null) {
      collectValidationErrors(child, found, depth + 1)
    }
  }
}

/**
 * Lists the validation messages in a Xero error body. Xero nests them as
 * `Elements[].ValidationErrors[].Message` (and deeper, under an element's
 * line items or addresses).
 * @param body - The parsed error body.
 * @returns The distinct messages, in order; empty when there are none.
 */
export const validationErrorsOf = (body: unknown): string[] => {
  const found: string[] = []
  collectValidationErrors(body, found, 0)
  return found
}

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.XERO_BASE_URL || XERO_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Resolves the access token for one call: the credentials' token (or the
 * function's current answer), else `XERO_ACCESS_TOKEN`.
 * @param source - The token or token function from `createProvider()`, if any.
 * @returns The token.
 * @throws {Error} A tagged config-missing error when no token is configured.
 * @throws {TypeError} When a token function returns something other than a non-empty string.
 */
const resolveAccessToken = async (source: XeroAccessTokenSource | undefined): Promise<string> => {
  if (typeof source === 'function') {
    const token: unknown = await source()
    if (typeof token !== 'string' || token === '') {
      throw new TypeError(
        'createProvider({ accessToken }) must return the current Xero access token as a non-empty string',
      )
    }
    return token
  }
  const token = source || process.env.XERO_ACCESS_TOKEN
  if (!token) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every call failing with Xero's 401.
    throw configNotConfiguredError('XERO_ACCESS_TOKEN', 'accounting')
  }
  return token
}

/**
 * Resolves the tenant id for one call: the credentials' tenant id, else
 * `XERO_TENANT_ID`.
 * @param configured - The tenant id from `createProvider()`, if any.
 * @returns The tenant id.
 * @throws {Error} A tagged config-missing error when no tenant id is configured,
 *   or a plain error when it is not a GUID.
 */
const resolveTenantId = (configured: string | undefined): string => {
  const tenantId = configured || process.env.XERO_TENANT_ID
  if (!tenantId) throw configNotConfiguredError('XERO_TENANT_ID', 'accounting')
  if (!isGuid(tenantId)) {
    throw new Error(
      'XERO_TENANT_ID must be the organisation tenant id — the tenantId GUID that ' +
        'GET https://api.xero.com/connections returns (e.g. 00000000-0000-0000-0000-000000000000) — ' +
        'not the organisation name or short code',
    )
  }
  return tenantId
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the token, a contact's
 * details or an amount.
 * @param name - The failure class (e.g. `XeroHttp429`, `XeroTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: XeroApiError): XeroApiError => {
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(error.type ? { detail: error.type } : {}),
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
  response: XeroResponse,
  what: string,
): XeroApiError =>
  failure(
    'XeroInvalidResponse',
    new XeroApiError(`Xero ${operation} returned a body that is not ${what}`, {
      operation,
      status: response.status,
      body: response.body,
    }),
  )

/**
 * Builds (and reports) the error for a non-2xx Xero response — also for a
 * status the caller accepted with `accept` and then decided is a failure.
 * @param operation - The provider operation.
 * @param response - The failed response.
 * @param rawText - The raw body text, quoted when the body is not JSON.
 * @returns The error to throw.
 */
export const xeroHttpError = (
  operation: string,
  response: XeroResponse,
  rawText?: string,
): XeroApiError => {
  const { status, body, headers } = response
  const type = stringOf(body, 'Type') ?? stringOf(body, 'Title')
  const validationErrors = validationErrorsOf(body)
  const detail =
    validationErrors.length > 0
      ? validationErrors.slice(0, MAX_QUOTED_VALIDATION_ERRORS).join('; ')
      : (stringOf(body, 'Message') ?? stringOf(body, 'Detail'))
  const retryAfter = headers.get('retry-after')
  const retryAfterSeconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined
  const rateLimitProblem = headers.get('x-rate-limit-problem') || undefined
  return failure(
    `XeroHttp${status}`,
    new XeroApiError(
      `Xero API error ${status}${type ? ` (${type})` : ''} during ${operation}` +
        `${detail ? `: ${detail.slice(0, 300)}` : ''}${STATUS_HINTS[status] ?? ''}`,
      {
        operation,
        status,
        type,
        validationErrors,
        retryAfterSeconds,
        rateLimitProblem,
        body: body ?? (rawText?.slice(0, 500) || undefined),
      },
    ),
  )
}

/**
 * Calls the Xero Accounting API.
 *
 * The environment is read INSIDE the call — never at import time — so an
 * `XERO_ACCESS_TOKEN` / `XERO_TENANT_ID` / `XERO_BASE_URL` resolved into
 * `process.env` after this module is imported (or refreshed later) is the
 * value used on the next call. Redirects are refused (`redirect: 'error'`)
 * so the bearer token is never replayed to another host.
 *
 * @param request - The method, path, query, body and accepted non-2xx statuses.
 * @param credentials - A token / tenant id that take precedence over the environment.
 * @returns The status, parsed body and headers of a 2xx (or accepted) response.
 * @throws {Error} A tagged config-missing error when no token or tenant id is configured.
 * @throws {XeroApiError} For any other non-2xx response, a network failure or a timeout.
 */
export async function xeroRequest(
  request: XeroRequest,
  credentials: XeroCredentials = {},
): Promise<XeroResponse> {
  const token = await resolveAccessToken(credentials.accessToken)
  const tenantId = resolveTenantId(credentials.tenantId)

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) query.set(key, value)
  }
  const search = query.toString()
  const url = `${resolveBaseUrl()}${request.path}${search ? `?${search}` : ''}`

  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    'xero-tenant-id': tenantId,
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
      signal: AbortSignal.timeout(XERO_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'XeroTimeout' : 'XeroNetworkError',
      new XeroApiError(
        timedOut
          ? `Xero ${request.operation} timed out after ${XERO_TIMEOUT_MS} ms`
          : `Xero ${request.operation} request failed before a response arrived`,
        { operation: request.operation, cause: error },
      ),
    )
  }

  const result: XeroResponse = {
    status: response.status,
    body: parseJson(text),
    headers: response.headers,
  }
  if (response.ok || request.accept?.includes(response.status)) return result
  throw xeroHttpError(request.operation, result, text)
}
