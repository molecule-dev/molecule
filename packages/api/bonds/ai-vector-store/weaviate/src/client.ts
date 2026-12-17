/**
 * Weaviate REST + GraphQL transport — one `fetch` per request, with failure
 * telemetry.
 *
 * Internal module (not re-exported from the package barrel): the provider
 * resolves where to send each request ({@link WeaviateTarget}) and this module
 * sends it, turning network failures into `WeaviateConnectionError`, non-2xx
 * responses into `WeaviateApiError`, and GraphQL `errors` into
 * `WeaviateApiError` (`code: 'graphql_error'`), emitting `bond.failure` before
 * each throw.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

import { WEAVIATE_GRAPHQL_ERROR_CODE, WeaviateApiError, WeaviateConnectionError } from './errors.js'
import type { WeaviateErrorBody } from './types.js'

/** The bond id reported in `bond.failure` telemetry. */
export const WEAVIATE_BOND_ID = 'ai-vector-store-weaviate'

/** Where and how to reach Weaviate — resolved fresh for every request. */
export interface WeaviateTarget {
  /** Base URL without a trailing slash or `/v1` (scheme, host, port, optional path prefix). */
  baseUrl: string
  /** The origin of `baseUrl` (no credentials, no path) — named in connection errors. */
  origin: string
  /** API key sent as `Authorization: Bearer <key>`, when configured. */
  apiKey: string | undefined
  /** Per-request timeout in milliseconds. */
  timeoutMs: number
}

/** One Weaviate REST request. */
export interface WeaviateRequest {
  /** The provider operation, reported in telemetry (`'query'`, `'upsert'`, …). */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** Path below the base URL, starting with `/v1/` (already URL-encoded). */
  path: string
  /** JSON request body, when the endpoint takes one. */
  body?: unknown
  /**
   * Non-2xx statuses that are an expected answer, returned to the caller instead
   * of thrown and tracked (e.g. `404` while probing whether a class exists).
   */
  expectedStatuses?: readonly number[]
}

/** A Weaviate response: its status, parsed JSON body and raw text. */
export interface WeaviateResponse {
  /** HTTP status. */
  status: number
  /** Parsed JSON body, or `undefined` when the body was empty or not JSON. */
  data: unknown
  /** The raw response text. */
  text: string
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The value to test.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads one key of a JSON object, tolerating any input.
 *
 * @param value - The value expected to be an object.
 * @param key - The key to read.
 * @returns The value at `key`, or `undefined` when `value` is not an object.
 */
export const field = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (a proxy's HTML page, a plain-text auth
    // refusal) is reported by the caller via the raw text.
    return undefined
  }
}

/**
 * Collects the `message` strings of a list of Weaviate error entries.
 *
 * @param entries - The value expected to be an array of `{ message }` objects.
 * @returns The messages found (empty when `entries` is not such an array).
 */
export const messagesIn = (entries: unknown): string[] =>
  Array.isArray(entries)
    ? entries
        .map((entry: unknown) => field(entry, 'message'))
        .filter((message): message is string => typeof message === 'string')
    : []

/**
 * Narrows a parsed error response to its messages: REST `{ error: [{ message }] }`,
 * GraphQL `{ errors: [{ message }] }`, or a bare `{ message }`.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): WeaviateErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const messages = [...messagesIn(parsed.error), ...messagesIn(parsed.errors)]
  if (typeof parsed.message === 'string') messages.push(parsed.message)
  return { messages }
}

/**
 * Emits `bond.failure` for this bond. Only the class-stable error name is sent
 * — never a message, which could carry request data.
 *
 * @param operation - The provider operation that failed.
 * @param name - The telemetry error class (`WeaviateHttp404`, `WeaviateGraphQLError`, …).
 */
export function trackWeaviateFailure(operation: string, name: string): void {
  trackBondFailure({ bond: WEAVIATE_BOND_ID, operation, error: { name } })
}

/**
 * Builds the error for a non-2xx response the caller decided not to accept
 * (a status it listed in `expectedStatuses` that turned out to be a real
 * failure), after emitting `bond.failure`.
 *
 * @param operation - The provider operation.
 * @param response - The response to report.
 * @returns The error to throw.
 */
export function weaviateResponseError(
  operation: string,
  response: WeaviateResponse,
): WeaviateApiError {
  trackWeaviateFailure(operation, `WeaviateHttp${response.status}`)
  return new WeaviateApiError(response.status, toErrorBody(response.data), response.text)
}

/**
 * Whether a thrown value is the abort raised by `AbortSignal.timeout`.
 *
 * @param error - The value `fetch` threw.
 * @returns `true` when the request timed out.
 */
const isTimeout = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'name' in error && error.name === 'TimeoutError'

/**
 * Sends one request to Weaviate. Statuses listed in `expectedStatuses` are
 * returned like a 2xx; any other non-2xx throws `WeaviateApiError`, and a
 * network failure, refused redirect or timeout throws `WeaviateConnectionError`
 * — both after emitting `bond.failure` (`WeaviateHttp<status>`,
 * `WeaviateConnectionError`, `WeaviateTimeout`).
 *
 * @param target - Where to send it (resolved from config and environment).
 * @param request - The request to send.
 * @returns The response status, parsed JSON body and raw text.
 * @throws {WeaviateConnectionError} when Weaviate cannot be reached in time.
 * @throws {WeaviateApiError} on an unexpected non-2xx status.
 */
export async function weaviateRequest(
  target: WeaviateTarget,
  request: WeaviateRequest,
): Promise<WeaviateResponse> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (request.body !== undefined) headers['Content-Type'] = 'application/json'
  if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`
  // Built outside the try: an invalid `timeoutMs` is a configuration bug that
  // must surface as itself, not as "could not reach Weaviate".
  const signal = AbortSignal.timeout(target.timeoutMs)

  let status: number
  let ok: boolean
  let text: string
  try {
    const response = await fetch(`${target.baseUrl}${request.path}`, {
      method: request.method,
      // A redirect would replay the Authorization header to wherever it points.
      redirect: 'error',
      headers,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal,
    })
    status = response.status
    ok = response.ok
    text = await response.text()
  } catch (error) {
    const timedOut = isTimeout(error)
    trackWeaviateFailure(
      request.operation,
      timedOut ? 'WeaviateTimeout' : 'WeaviateConnectionError',
    )
    throw new WeaviateConnectionError(target.origin, timedOut, target.timeoutMs, error)
  }

  const response: WeaviateResponse = { status, data: parseJson(text), text }
  if (ok || request.expectedStatuses?.includes(status)) return response
  throw weaviateResponseError(request.operation, response)
}

/**
 * Runs one GraphQL query (`POST /v1/graphql`). Weaviate reports query errors
 * (an unknown class or property, an invalid filter, a vector of the wrong
 * length) inside a 200 response; any entry in `errors` throws
 * `WeaviateApiError` with `code: 'graphql_error'` after emitting
 * `bond.failure` (`WeaviateGraphQLError`).
 *
 * @param target - Where to send it.
 * @param operation - The provider operation, for telemetry.
 * @param query - The complete GraphQL document (every literal already escaped).
 * @returns The response's `data` object.
 * @throws {WeaviateApiError} when the response carries GraphQL errors or a non-2xx status.
 * @throws {WeaviateConnectionError} when Weaviate cannot be reached in time.
 */
export async function weaviateGraphQL(
  target: WeaviateTarget,
  operation: string,
  query: string,
): Promise<unknown> {
  const response = await weaviateRequest(target, {
    operation,
    method: 'POST',
    path: '/v1/graphql',
    body: { query },
  })
  const errors = field(response.data, 'errors')
  if (Array.isArray(errors) && errors.length > 0) {
    trackWeaviateFailure(operation, 'WeaviateGraphQLError')
    const messages = messagesIn(errors)
    throw new WeaviateApiError(
      response.status,
      { messages: messages.length > 0 ? messages : ['unknown GraphQL error'] },
      response.text,
      WEAVIATE_GRAPHQL_ERROR_CODE,
    )
  }
  return field(response.data, 'data')
}
