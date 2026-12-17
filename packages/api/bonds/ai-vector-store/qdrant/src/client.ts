/**
 * Qdrant REST transport — one `fetch` per request, with failure telemetry.
 *
 * Internal module (not re-exported from the package barrel): the provider
 * resolves where to send each request ({@link QdrantTarget}) and this module
 * sends it, turning network failures into `QdrantConnectionError` and non-2xx
 * responses into `QdrantApiError`, emitting `bond.failure` before each throw.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

import { QdrantApiError, QdrantConnectionError } from './errors.js'
import type { QdrantErrorBody } from './types.js'

/** The bond id reported in `bond.failure` telemetry. */
export const QDRANT_BOND_ID = 'ai-vector-store-qdrant'

/** Where and how to reach Qdrant — resolved fresh for every request. */
export interface QdrantTarget {
  /** REST base URL without a trailing slash (scheme, host, port, optional path prefix). */
  baseUrl: string
  /** The origin of `baseUrl` (no credentials, no path) — named in connection errors. */
  origin: string
  /** API key sent as the `api-key` header, when configured. */
  apiKey: string | undefined
  /** Per-request timeout in milliseconds. */
  timeoutMs: number
}

/** One Qdrant REST request. */
export interface QdrantRequest {
  /** The provider operation, reported in telemetry (`'query'`, `'upsert'`, …). */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'PUT' | 'POST' | 'DELETE'
  /** Path below the base URL, starting with `/` (already URL-encoded). */
  path: string
  /** JSON request body, when the endpoint takes one. */
  body?: unknown
  /**
   * Non-2xx statuses that are an expected answer, returned to the caller instead
   * of thrown and tracked (e.g. `404` while probing whether a collection exists).
   */
  expectedStatuses?: readonly number[]
}

/** A Qdrant REST response: its status and parsed JSON body. */
export interface QdrantResponse {
  /** HTTP status. */
  status: number
  /** Parsed JSON body, or `undefined` when the body was empty or not JSON. */
  data: unknown
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The value to test.
 * @returns `true` for an object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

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
    // Intentional: a non-JSON body (a proxy's HTML page, Qdrant's plain-text
    // auth refusal) is reported by the caller via the raw text.
    return undefined
  }
}

/**
 * Narrows a parsed error response to Qdrant's `{ status: { error }, time }` shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): QdrantErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const status = parsed.status
  return {
    error: isRecord(status) && typeof status.error === 'string' ? status.error : undefined,
    time: typeof parsed.time === 'number' ? parsed.time : undefined,
  }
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
 * Sends one request to Qdrant. Statuses listed in `expectedStatuses` are
 * returned like a 2xx; any other non-2xx throws `QdrantApiError`, and a
 * network failure or timeout throws `QdrantConnectionError` — both after
 * emitting `bond.failure` (`QdrantHttp<status>`, `QdrantConnectionError`,
 * `QdrantTimeout`).
 *
 * @param target - Where to send it (resolved from config and environment).
 * @param request - The request to send.
 * @returns The response status and parsed JSON body.
 * @throws {QdrantConnectionError} when Qdrant cannot be reached in time.
 * @throws {QdrantApiError} on an unexpected non-2xx status.
 */
export async function qdrantRequest(
  target: QdrantTarget,
  request: QdrantRequest,
): Promise<QdrantResponse> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (request.body !== undefined) headers['Content-Type'] = 'application/json'
  if (target.apiKey) headers['api-key'] = target.apiKey
  // Built outside the try: an invalid `timeoutMs` is a configuration bug that
  // must surface as itself, not as "could not reach Qdrant".
  const signal = AbortSignal.timeout(target.timeoutMs)

  let status: number
  let ok: boolean
  let text: string
  try {
    const response = await fetch(`${target.baseUrl}${request.path}`, {
      method: request.method,
      // A redirect would replay the `api-key` header to wherever it points.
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
    trackBondFailure({
      bond: QDRANT_BOND_ID,
      operation: request.operation,
      error: { name: timedOut ? 'QdrantTimeout' : 'QdrantConnectionError' },
    })
    throw new QdrantConnectionError(target.origin, timedOut, target.timeoutMs, error)
  }

  const data = parseJson(text)
  if (ok || request.expectedStatuses?.includes(status)) return { status, data }

  trackBondFailure({
    bond: QDRANT_BOND_ID,
    operation: request.operation,
    error: { name: `QdrantHttp${status}` },
  })
  throw new QdrantApiError(status, toErrorBody(data), text)
}
