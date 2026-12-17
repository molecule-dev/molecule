/**
 * Zendesk HTTP client — a thin `fetch` wrapper around the Support REST API v2.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** How long one Zendesk API call may take before it is aborted, in milliseconds. */
export const ZENDESK_TIMEOUT_MS = 15_000

/**
 * What `ZENDESK_SUBDOMAIN` must look like: one DNS label (letters, digits
 * and inner hyphens, at most 63 characters). Anything else — a full host, a
 * URL, a path, `@`, `#` or `:` — could point the credentials at another
 * host, so it is refused before any request.
 */
export const ZENDESK_SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'support-zendesk'

/** A credential value: visible ASCII only (no spaces, line breaks or control characters). */
const CREDENTIAL_FORMAT = /^[\x21-\x7e]+$/

/**
 * Zendesk gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is Zendesk's error name (e.g. `'RecordNotFound'`, `'RecordInvalid'`,
 * `'Forbidden'`), `requestId` is the `X-Request-Id` Zendesk support asks
 * for, and `retryAfter` is the `Retry-After` delay in seconds (a 429 rate
 * limit). Deliberately NOT tagged with `statusCode` / `errorKey`: the
 * failure describes OUR request to Zendesk, not the caller's request to the
 * app, so the API middleware must fall through to its generic 500 rather
 * than echo it.
 */
export class ZendeskApiError extends Error {
  /** HTTP status of the Zendesk response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Zendesk's error name from the response body, when present. */
  readonly code: string | undefined
  /** Zendesk's `X-Request-Id` for the failed call, when present. */
  readonly requestId: string | undefined
  /** Seconds to wait before retrying (`Retry-After`), when Zendesk sent one. */
  readonly retryAfter: number | undefined
  /** The provider operation that failed (e.g. `'createConversation'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Zendesk call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, code, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Zendesk's error name, if the body carried one.
   * @param details.requestId - Zendesk's request id, if the response carried one.
   * @param details.retryAfter - The `Retry-After` delay in seconds, if the response carried one.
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
      retryAfter?: number
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'ZendeskApiError'
    this.operation = details.operation
    this.status = details.status
    this.code = details.code
    this.requestId = details.requestId
    this.retryAfter = details.retryAfter
    this.body = details.body
  }
}

/** One Zendesk API call. */
export interface ZendeskRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PUT'
  /**
   * The path below the base URL, starting with `/` and ending with `.json`,
   * with every segment already encoded (e.g. `/tickets/123.json`).
   */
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

/** The answer to one Zendesk API call. */
export interface ZendeskResponse {
  /** HTTP status. */
  status: number
  /** The parsed JSON body; `undefined` for an empty or non-JSON body. */
  body: unknown
  /** The response headers. */
  headers: Headers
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
 * Reads a non-empty string property.
 * @param record - The value to read from.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
const stringOf = (record: unknown, key: string): string | undefined => {
  if (!isRecord(record)) return undefined
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Reads the first validation message of a `RecordInvalid` body's `details`
 * (`{ details: { email: [{ description: 'Email: is invalid' }] } }`).
 * @param details - The `details` value.
 * @returns The first description, when present.
 */
const firstDetail = (details: unknown): string | undefined => {
  if (!isRecord(details)) return undefined
  for (const entries of Object.values(details)) {
    const first: unknown = Array.isArray(entries) ? entries[0] : undefined
    const description = stringOf(first, 'description')
    if (description) return description
  }
  return undefined
}

/**
 * Reads Zendesk's error name and message from an error body. Zendesk answers
 * with `{ error: 'RecordNotFound', description: 'Not found' }`,
 * `{ error: 'RecordInvalid', description, details }`,
 * `{ error: { title, message } }` or `{ errors: [{ code, title, detail }] }`.
 * @param body - The parsed body.
 * @returns The error name and message (each may be absent).
 */
export const errorOf = (body: unknown): { code?: string; message?: string } => {
  if (!isRecord(body)) return {}
  const error = body.error
  if (typeof error === 'string' && error !== '') {
    const description = stringOf(body, 'description')
    const detail = firstDetail(body.details)
    const message = description && detail ? `${description}: ${detail}` : (detail ?? description)
    return { code: error.slice(0, 100), ...(message ? { message } : {}) }
  }
  if (isRecord(error)) {
    const code = stringOf(error, 'title')
    const message = stringOf(error, 'message')
    return { ...(code ? { code: code.slice(0, 100) } : {}), ...(message ? { message } : {}) }
  }
  const first: unknown = Array.isArray(body.errors) ? body.errors[0] : undefined
  const code = stringOf(first, 'code') ?? stringOf(first, 'title')
  const message = stringOf(first, 'detail') ?? stringOf(first, 'title')
  return { ...(code ? { code: code.slice(0, 100) } : {}), ...(message ? { message } : {}) }
}

/**
 * Reads the `Retry-After` delay Zendesk sends with a 429 (or 503).
 * @param headers - The response headers.
 * @returns The delay in whole seconds, or `undefined` when absent or not a number.
 */
const retryAfterOf = (headers: Headers): number | undefined => {
  const value = headers.get('retry-after')?.trim()
  if (!value || !/^\d{1,9}$/.test(value)) return undefined
  return Number(value)
}

/**
 * Builds the error for a setting that is present but unusable. Tagged like a
 * missing secret (clean 503, `config.notConfigured`): the capability cannot
 * work until the setting is fixed.
 * @param key - The setting's key.
 * @param problem - What is wrong with it and how to fix it.
 * @returns The tagged error.
 */
const configInvalidError = (
  key: string,
  problem: string,
): Error & { statusCode: number; errorKey: string } =>
  Object.assign(new Error(`${key} ${problem} — Support is disabled until it is fixed.`), {
    statusCode: 503,
    errorKey: 'config.notConfigured',
  })

/**
 * Reads a setting from the environment, trimmed.
 * @param key - The environment variable.
 * @returns The value, or `undefined` when unset or blank.
 */
const env = (key: string): string | undefined => {
  const value = process.env[key]?.trim()
  return value ? value : undefined
}

/**
 * Checks a `ZENDESK_BASE_URL` override and returns it without a trailing slash.
 * @param value - The configured value.
 * @returns The base URL.
 * @throws {Error} A tagged config error when it is not an http(s) URL ending in `/api/v2`.
 */
const checkBaseUrl = (value: string): string => {
  let url: URL
  try {
    url = new URL(value)
  } catch (_error) {
    // Intentional: the parse error carries nothing beyond "not a URL", which
    // the tagged config error below states with the fix.
    throw configInvalidError(
      'ZENDESK_BASE_URL',
      'must be an absolute URL such as https://acme.zendesk.com/api/v2',
    )
  }
  const pathname = url.pathname.replace(/\/+$/, '')
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    !pathname.endsWith('/api/v2')
  ) {
    throw configInvalidError(
      'ZENDESK_BASE_URL',
      'must be an http(s) URL ending in /api/v2, with no credentials, query or fragment ' +
        '(e.g. https://acme.zendesk.com/api/v2)',
    )
  }
  return `${url.origin}${pathname}`
}

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored): `ZENDESK_BASE_URL` when set, else
 * `https://<ZENDESK_SUBDOMAIN>.zendesk.com/api/v2`.
 * @returns The base URL without a trailing slash.
 * @throws {Error} A tagged config error when the subdomain is missing or not a single DNS label,
 *   or the override is not a usable URL.
 */
export const resolveBaseUrl = (): string => {
  const override = env('ZENDESK_BASE_URL')
  if (override) return checkBaseUrl(override)
  const subdomain = env('ZENDESK_SUBDOMAIN')
  if (!subdomain) throw configNotConfiguredError('ZENDESK_SUBDOMAIN', 'Support')
  if (!ZENDESK_SUBDOMAIN_PATTERN.test(subdomain)) {
    const label = /^(?:https?:\/\/)?([a-z0-9-]+)\.zendesk\.com\b/i.exec(subdomain)?.[1]
    throw configInvalidError(
      'ZENDESK_SUBDOMAIN',
      'must be only your Zendesk subdomain (letters, digits and "-"), e.g. "acme" for ' +
        `https://acme.zendesk.com${label ? ` — set it to "${label}"` : ''}`,
    )
  }
  return `https://${subdomain.toLowerCase()}.zendesk.com/api/v2`
}

/**
 * Resolves the `Authorization` header from the environment on each call:
 * `Bearer <ZENDESK_ACCESS_TOKEN>` when an OAuth token is set, else HTTP
 * Basic `<ZENDESK_EMAIL>/token:<ZENDESK_API_TOKEN>`.
 * @returns The header value.
 * @throws {Error} A tagged config error naming the missing or malformed credential.
 */
export const resolveAuthorization = (): string => {
  const accessToken = env('ZENDESK_ACCESS_TOKEN')
  if (accessToken) {
    if (!CREDENTIAL_FORMAT.test(accessToken)) {
      throw configInvalidError('ZENDESK_ACCESS_TOKEN', 'contains spaces or line breaks')
    }
    return `Bearer ${accessToken}`
  }
  const apiToken = env('ZENDESK_API_TOKEN')
  if (!apiToken) throw configNotConfiguredError('ZENDESK_API_TOKEN', 'Support')
  if (!CREDENTIAL_FORMAT.test(apiToken)) {
    throw configInvalidError('ZENDESK_API_TOKEN', 'contains spaces or line breaks')
  }
  // Tolerate the documented "email/token" form pasted whole into ZENDESK_EMAIL.
  const email = env('ZENDESK_EMAIL')?.replace(/\/token$/i, '')
  if (!email) throw configNotConfiguredError('ZENDESK_EMAIL', 'Support')
  if (!CREDENTIAL_FORMAT.test(email) || !email.includes('@')) {
    throw configInvalidError(
      'ZENDESK_EMAIL',
      'must be the email address of the agent the API token belongs to',
    )
  }
  return `Basic ${Buffer.from(`${email}/token:${apiToken}`, 'utf8').toString('base64')}`
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never a credential, a message body
 * or an email.
 * @param name - The failure class (e.g. `ZendeskHttp429`, `ZendeskTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: ZendeskApiError): ZendeskApiError => {
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Builds (and reports) the error for a non-2xx response.
 * @param operation - The provider operation.
 * @param response - The response.
 * @param raw - The raw response text, kept (truncated) when the body is not JSON.
 * @returns The error to throw.
 */
export const httpError = (
  operation: string,
  response: ZendeskResponse,
  raw = '',
): ZendeskApiError => {
  const { code, message } = errorOf(response.body)
  return failure(
    `ZendeskHttp${response.status}`,
    new ZendeskApiError(
      `Zendesk API error ${response.status}${code ? ` (${code})` : ''} during ` +
        `${operation}${message ? `: ${message.slice(0, 300)}` : ''}`,
      {
        operation,
        status: response.status,
        code,
        requestId: response.headers.get('x-request-id') ?? undefined,
        retryAfter: retryAfterOf(response.headers),
        body: response.body ?? (raw.slice(0, 500) || undefined),
      },
    ),
  )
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
  response: ZendeskResponse,
  what: string,
): ZendeskApiError =>
  failure(
    'ZendeskInvalidResponse',
    new ZendeskApiError(`Zendesk ${operation} returned a body that is not ${what}`, {
      operation,
      status: response.status,
      requestId: response.headers.get('x-request-id') ?? undefined,
      body: response.body,
    }),
  )

/**
 * Calls the Zendesk Support REST API v2.
 *
 * The environment is read INSIDE the call — never at import time — so
 * credentials resolved into `process.env` after this module is imported are
 * the values used on the next call. Redirects are refused
 * (`redirect: 'error'`) so the credentials are never replayed to another host.
 *
 * @param request - The method, path, query, body and accepted non-2xx statuses.
 * @returns The status, parsed body and headers of a 2xx (or accepted) response.
 * @throws {Error} A tagged config error when a required setting is missing or malformed.
 * @throws {ZendeskApiError} For any other non-2xx response, a network failure or a timeout.
 */
export async function zendeskRequest(request: ZendeskRequest): Promise<ZendeskResponse> {
  const baseUrl = resolveBaseUrl()
  const authorization = resolveAuthorization()

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) query.set(key, value)
  }
  const search = query.toString()
  const url = `${baseUrl}${request.path}${search ? `?${search}` : ''}`

  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: authorization,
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
      signal: AbortSignal.timeout(ZENDESK_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'ZendeskTimeout' : 'ZendeskNetworkError',
      new ZendeskApiError(
        timedOut
          ? `Zendesk ${request.operation} timed out after ${ZENDESK_TIMEOUT_MS} ms`
          : `Zendesk ${request.operation} request failed before a response arrived`,
        { operation: request.operation, cause: error },
      ),
    )
  }

  const answer: ZendeskResponse = {
    status: response.status,
    body: parseJson(text),
    headers: response.headers,
  }
  if (response.ok || request.accept?.includes(response.status)) return answer
  throw httpError(request.operation, answer, text)
}
