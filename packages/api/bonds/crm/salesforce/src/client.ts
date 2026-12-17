/**
 * Salesforce HTTP client — a thin `fetch` wrapper around the REST API.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { accessToken } from './auth.js'
import {
  resolveApiVersion,
  resolveCredentials,
  resolveOrigin,
  SALESFORCE_TIMEOUT_MS,
} from './config.js'
import { failure, isRecord, SalesforceApiError } from './errors.js'

/** One Salesforce REST API call. */
export interface SalesforceRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  /**
   * The path below `/services/data/vXX.X`, starting with `/` (e.g.
   * `/sobjects/Contact`), with every segment already validated or encoded.
   */
  path: string
  /** Query parameters; `undefined` values are left out. */
  query?: Record<string, string | undefined>
  /** JSON request body. */
  body?: unknown
  /**
   * Non-2xx statuses handed back to the caller instead of thrown (e.g. `404`
   * for a delete that treats a missing record as done).
   */
  accept?: readonly number[]
}

/** The answer to one Salesforce API call. */
export interface SalesforceResponse {
  /** HTTP status. */
  status: number
  /** The parsed JSON body; `undefined` for an empty body (e.g. 204). */
  body: unknown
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
 * Reads Salesforce's error details from an error body — an array of
 * `{ message, errorCode, fields }` (sometimes a single such object).
 * @param body - The parsed body.
 * @returns The first error's code, message and fields.
 */
export const errorDetails = (
  body: unknown,
): { errorCode?: string; message?: string; fields?: string[] } => {
  const first: unknown = Array.isArray(body) ? body[0] : body
  if (!isRecord(first)) return {}
  const errorCode =
    typeof first.errorCode === 'string' && first.errorCode !== ''
      ? first.errorCode
      : typeof first.statusCode === 'string' && first.statusCode !== ''
        ? first.statusCode
        : undefined
  const message =
    typeof first.message === 'string' && first.message !== '' ? first.message : undefined
  const fields = Array.isArray(first.fields)
    ? first.fields.filter((field): field is string => typeof field === 'string')
    : undefined
  return {
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(message === undefined ? {} : { message }),
    ...(fields === undefined || fields.length === 0 ? {} : { fields }),
  }
}

/**
 * Sends one request with one token.
 * @param request - The call.
 * @param url - The full URL.
 * @param token - The bearer token.
 * @returns The response and its text.
 * @throws {SalesforceApiError} On a network failure or timeout.
 */
const send = async (
  request: SalesforceRequest,
  url: string,
  token: string,
): Promise<{ response: Response; text: string }> => {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  }
  if (request.body !== undefined) headers['Content-Type'] = 'application/json'
  try {
    const response = await fetch(url, {
      method: request.method,
      redirect: 'error',
      headers,
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: AbortSignal.timeout(SALESFORCE_TIMEOUT_MS),
    })
    return { response, text: await response.text() }
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'SalesforceTimeout' : 'SalesforceNetworkError',
      new SalesforceApiError(
        timedOut
          ? `Salesforce ${request.operation} timed out after ${SALESFORCE_TIMEOUT_MS} ms`
          : `Salesforce ${request.operation} request failed before a response arrived`,
        { operation: request.operation, cause: error },
      ),
    )
  }
}

/**
 * Calls the Salesforce REST API at
 * `<SALESFORCE_BASE_URL or SALESFORCE_INSTANCE_URL>/services/data/v<version><path>`.
 *
 * The environment is read INSIDE the call — never at import time. Redirects
 * are refused (`redirect: 'error'`) so the bearer token is never replayed to
 * another host. With client credentials, a 401 (expired session) renews the
 * token once and repeats the call; Salesforce rejects a request with an
 * invalid session before acting on it, so the repeat cannot apply a write
 * twice.
 *
 * @param request - The method, path, query, body and accepted non-2xx statuses.
 * @returns The status and parsed body of a 2xx (or accepted) response.
 * @throws {Error} A tagged config-missing error when the instance URL or credentials are not set.
 * @throws {SalesforceApiError} For any other non-2xx response, a network failure, a timeout or a
 *   failed token exchange.
 */
export async function salesforceRequest(request: SalesforceRequest): Promise<SalesforceResponse> {
  const origin = resolveOrigin()
  const version = resolveApiVersion()
  const credentials = resolveCredentials()

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) query.set(key, value)
  }
  const search = query.toString()
  const url = `${origin}/services/data/v${version}${request.path}${search ? `?${search}` : ''}`

  let auth = await accessToken(origin, credentials, request.operation)
  let { response, text } = await send(request, url, auth.token)
  if (response.status === 401 && auth.renewable) {
    auth = await accessToken(origin, credentials, request.operation, auth.token)
    ;({ response, text } = await send(request, url, auth.token))
  }

  const parsed = parseJson(text)
  if (response.ok || request.accept?.includes(response.status)) {
    return { status: response.status, body: parsed ?? (text ? text.slice(0, 500) : undefined) }
  }
  throw httpFailure(request.operation, {
    status: response.status,
    body: parsed ?? text.slice(0, 500),
  })
}

/**
 * Builds (and reports) the error for a non-2xx Salesforce answer — used by
 * the client itself and by callers that accepted a status to inspect it first.
 * @param operation - The provider operation.
 * @param response - The response.
 * @param response.status - Its HTTP status.
 * @param response.body - Its parsed body (or the start of a non-JSON one).
 * @returns The error to throw.
 */
export const httpFailure = (
  operation: string,
  response: { status: number; body: unknown },
): SalesforceApiError => {
  const { errorCode, message, fields } = errorDetails(response.body)
  return failure(
    `SalesforceHttp${response.status}`,
    new SalesforceApiError(
      `Salesforce API error ${response.status}${errorCode ? ` (${errorCode})` : ''} during ` +
        `${operation}${message ? `: ${message.slice(0, 300)}` : ''}`,
      {
        operation,
        status: response.status,
        ...(errorCode === undefined ? {} : { errorCode }),
        ...(fields === undefined ? {} : { fields }),
        body: response.body === '' ? undefined : response.body,
      },
    ),
  )
}
