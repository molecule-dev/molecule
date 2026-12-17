/**
 * Mailchimp HTTP client — a thin `fetch` wrapper around the Marketing API v3.
 *
 * @module
 */

import { createHash } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** How long one Mailchimp API call may take before it is aborted, in milliseconds. */
export const MAILCHIMP_TIMEOUT_MS = 15_000

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'email-marketing-mailchimp'

/**
 * A Mailchimp datacenter id (`us21`, …). It becomes part of the API host
 * name, so anything else is refused rather than put into a URL.
 */
const DATACENTER = /^[a-z]{2,}[0-9]+$/

/**
 * Mailchimp gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived),
 * `title` is Mailchimp's error title (e.g. `'Invalid Resource'`,
 * `'Resource Not Found'`, `'API Key Invalid'`), `detail` its explanation, and
 * `instance` the id Mailchimp support asks for. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: the failure describes OUR request to Mailchimp,
 * not the caller's request to the app, so the API middleware must fall
 * through to its generic 500 rather than echo it.
 */
export class MailchimpApiError extends Error {
  /** HTTP status of the Mailchimp response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Mailchimp's error title, when the body carried one. */
  readonly title: string | undefined
  /** Mailchimp's error detail, when the body carried one. */
  readonly detail: string | undefined
  /** Mailchimp's error instance id, when the body carried one. */
  readonly instance: string | undefined
  /** The provider operation that failed (e.g. `'upsertContact'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Mailchimp call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, title, detail, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.title - Mailchimp's error title, if the body carried one.
   * @param details.detail - Mailchimp's error detail, if the body carried one.
   * @param details.instance - Mailchimp's error instance id, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      title?: string
      detail?: string
      instance?: string
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'MailchimpApiError'
    this.operation = details.operation
    this.status = details.status
    this.title = details.title
    this.detail = details.detail
    this.instance = details.instance
    this.body = details.body
  }
}

/** One Mailchimp API call. */
export interface MailchimpRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** The path below the API root (`…/3.0`), starting with `/`, with every segment already encoded. */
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

/** The answer to one Mailchimp API call. */
export interface MailchimpResponse {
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
 * Mailchimp's subscriber hash: the MD5 hex digest of the lower-cased email.
 * It addresses a member in every `/lists/{list_id}/members/…` path.
 * @param email - The member's email.
 * @returns The 32-character hex hash.
 */
export const subscriberHash = (email: string): string =>
  createHash('md5').update(email.trim().toLowerCase()).digest('hex')

/**
 * Reads the API key from the environment on each call (late secrets
 * resolution is honored).
 * @returns The API key.
 * @throws {Error} A tagged config-missing error when `MAILCHIMP_API_KEY` is not set.
 */
export const requireApiKey = (): string => {
  const apiKey = process.env.MAILCHIMP_API_KEY
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every call failing with Mailchimp's 401.
    throw configNotConfiguredError('MAILCHIMP_API_KEY', 'Email marketing')
  }
  return apiKey
}

/**
 * Resolves the API root: `MAILCHIMP_BASE_URL` when set, otherwise
 * `https://<dc>.api.mailchimp.com/3.0` with the datacenter taken from the
 * API key's suffix. Read on each call; any trailing slash is trimmed.
 * @param apiKey - The API key.
 * @returns The API root without a trailing slash.
 * @throws {Error} A tagged config error when the key has no valid datacenter
 *   suffix and no `MAILCHIMP_BASE_URL` is set.
 */
export const resolveBaseUrl = (apiKey: string): string => {
  const override = process.env.MAILCHIMP_BASE_URL
  if (override) return override.replace(/\/+$/, '')
  const dash = apiKey.lastIndexOf('-')
  const datacenter = dash === -1 ? '' : apiKey.slice(dash + 1)
  if (!DATACENTER.test(datacenter)) {
    // Same tag as a missing key: the bond is not usable until the key is fixed.
    throw Object.assign(
      new Error(
        'MAILCHIMP_API_KEY has no datacenter suffix (a Mailchimp key ends in "-us21" or ' +
          'similar) — Email marketing is disabled. Copy the whole key from Mailchimp → ' +
          'Profile → Extras → API keys, or set MAILCHIMP_BASE_URL to your API root.',
      ),
      { statusCode: 503, errorKey: 'config.notConfigured' },
    )
  }
  return `https://${datacenter}.api.mailchimp.com/3.0`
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
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the key, an email or merge
 * field values.
 * @param name - The failure class (e.g. `MailchimpHttp400`, `MailchimpTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: MailchimpApiError): MailchimpApiError => {
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(error.title ? { detail: error.title } : {}),
  })
  return error
}

/**
 * Builds (and reports) the error for a non-2xx Mailchimp response — used by
 * the client for unaccepted statuses and by callers for an accepted status
 * that turned out to be a failure after all.
 * @param operation - The provider operation.
 * @param response - The response.
 * @returns The error to throw.
 */
export const responseError = (
  operation: string,
  response: MailchimpResponse,
): MailchimpApiError => {
  const title = stringOf(response.body, 'title')
  const detail = stringOf(response.body, 'detail')
  return failure(
    `MailchimpHttp${response.status}`,
    new MailchimpApiError(
      `Mailchimp API error ${response.status}${title ? ` (${title})` : ''} during ` +
        `${operation}${detail ? `: ${detail.slice(0, 300)}` : ''}`,
      {
        operation,
        status: response.status,
        title,
        detail,
        instance: stringOf(response.body, 'instance'),
        body: response.body,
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
  response: MailchimpResponse,
  what: string,
): MailchimpApiError =>
  failure(
    'MailchimpInvalidResponse',
    new MailchimpApiError(`Mailchimp ${operation} returned a body that is not ${what}`, {
      operation,
      status: response.status,
      body: response.body,
    }),
  )

/**
 * Calls the Mailchimp Marketing API.
 *
 * The environment is read INSIDE the call — never at import time — so a
 * `MAILCHIMP_API_KEY` / `MAILCHIMP_BASE_URL` resolved into `process.env`
 * after this module is imported is the value used on the next call.
 * Authenticates with HTTP Basic (`anystring:<key>`). Redirects are refused
 * (`redirect: 'error'`) so the key is never replayed to another host.
 *
 * @param request - The method, path, query, body and accepted non-2xx statuses.
 * @returns The status and parsed body of a 2xx (or accepted) response.
 * @throws {Error} A tagged config error when `MAILCHIMP_API_KEY` is missing or has no datacenter.
 * @throws {MailchimpApiError} For any other non-2xx response, a network failure or a timeout.
 */
export async function mailchimpRequest(request: MailchimpRequest): Promise<MailchimpResponse> {
  const apiKey = requireApiKey()

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) query.set(key, value)
  }
  const search = query.toString()
  const url = `${resolveBaseUrl(apiKey)}${request.path}${search ? `?${search}` : ''}`

  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Basic ${Buffer.from(`anystring:${apiKey}`).toString('base64')}`,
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
      signal: AbortSignal.timeout(MAILCHIMP_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'MailchimpTimeout' : 'MailchimpNetworkError',
      new MailchimpApiError(
        timedOut
          ? `Mailchimp ${request.operation} timed out after ${MAILCHIMP_TIMEOUT_MS} ms`
          : `Mailchimp ${request.operation} request failed before a response arrived`,
        { operation: request.operation, cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  if (response.ok || request.accept?.includes(response.status)) {
    return { status: response.status, body: parsed }
  }
  throw responseError(request.operation, {
    status: response.status,
    body: parsed ?? (text.slice(0, 500) || undefined),
  })
}
