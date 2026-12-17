/**
 * HubSpot HTTP client — a thin `fetch` wrapper around the CRM REST API.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** HubSpot's API base URL. Override with `HUBSPOT_BASE_URL`. */
export const HUBSPOT_DEFAULT_BASE_URL = 'https://api.hubapi.com'

/** How long one HubSpot API call may take before it is aborted, in milliseconds. */
export const HUBSPOT_TIMEOUT_MS = 15_000

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'crm-hubspot'

/**
 * HubSpot gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived),
 * `category` is HubSpot's error category when the body carried one (e.g.
 * `VALIDATION_ERROR`, `OBJECT_NOT_FOUND`, `CONFLICT`, `RATE_LIMITS`), and
 * `correlationId` is the id HubSpot support asks for. Deliberately NOT tagged
 * with `statusCode` / `errorKey`: the failure describes OUR request to
 * HubSpot, not the caller's request to the app, so the API middleware must
 * fall through to its generic 500 rather than echo it.
 */
export class HubSpotApiError extends Error {
  /** HTTP status of the HubSpot response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** HubSpot's error category from the body, when present. */
  readonly category: string | undefined
  /** HubSpot's correlation id for the failed call, when present. */
  readonly correlationId: string | undefined
  /** The provider operation that failed (e.g. `'upsertContact'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a HubSpot call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, category, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.category - HubSpot's error category, if the body carried one.
   * @param details.correlationId - HubSpot's correlation id, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      category?: string
      correlationId?: string
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'HubSpotApiError'
    this.operation = details.operation
    this.status = details.status
    this.category = details.category
    this.correlationId = details.correlationId
    this.body = details.body
  }
}

/** One HubSpot API call. */
export interface HubSpotRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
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

/** The answer to one HubSpot API call. */
export interface HubSpotResponse {
  /** HTTP status. */
  status: number
  /** The parsed JSON body; `undefined` for an empty body. */
  body: unknown
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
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
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.HUBSPOT_BASE_URL || HUBSPOT_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the token, a record's
 * properties or an email.
 * @param name - The failure class (e.g. `HubSpotHttp429`, `HubSpotTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: HubSpotApiError): HubSpotApiError => {
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(error.category ? { detail: error.category } : {}),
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
  response: HubSpotResponse,
  what: string,
): HubSpotApiError =>
  failure(
    'HubSpotInvalidResponse',
    new HubSpotApiError(`HubSpot ${operation} returned a body that is not ${what}`, {
      operation,
      status: response.status,
      body: response.body,
    }),
  )

/**
 * Calls the HubSpot API.
 *
 * The environment is read INSIDE the call — never at import time — so a
 * `HUBSPOT_ACCESS_TOKEN` / `HUBSPOT_BASE_URL` resolved into `process.env`
 * after this module is imported is the value used on the next call.
 * Redirects are refused (`redirect: 'error'`) so the bearer token is never
 * replayed to another host.
 *
 * @param request - The method, path, query, body and accepted non-2xx statuses.
 * @returns The status and parsed body of a 2xx (or accepted) response.
 * @throws {Error} A tagged config-missing error when `HUBSPOT_ACCESS_TOKEN` is not set.
 * @throws {HubSpotApiError} For any other non-2xx response, a network failure or a timeout.
 */
export async function hubspotRequest(request: HubSpotRequest): Promise<HubSpotResponse> {
  const token = process.env.HUBSPOT_ACCESS_TOKEN
  if (!token) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every call failing with HubSpot's 401.
    throw configNotConfiguredError('HUBSPOT_ACCESS_TOKEN', 'CRM')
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
      signal: AbortSignal.timeout(HUBSPOT_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'HubSpotTimeout' : 'HubSpotNetworkError',
      new HubSpotApiError(
        timedOut
          ? `HubSpot ${request.operation} timed out after ${HUBSPOT_TIMEOUT_MS} ms`
          : `HubSpot ${request.operation} request failed before a response arrived`,
        { operation: request.operation, cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  if (response.ok || request.accept?.includes(response.status)) {
    return { status: response.status, body: parsed }
  }

  const category = stringOf(parsed, 'category')
  const hubspotMessage = stringOf(parsed, 'message')
  throw failure(
    `HubSpotHttp${response.status}`,
    new HubSpotApiError(
      `HubSpot API error ${response.status}${category ? ` (${category})` : ''} during ` +
        `${request.operation}${hubspotMessage ? `: ${hubspotMessage.slice(0, 300)}` : ''}`,
      {
        operation: request.operation,
        status: response.status,
        category,
        correlationId: stringOf(parsed, 'correlationId'),
        body: parsed ?? (text.slice(0, 500) || undefined),
      },
    ),
  )
}
