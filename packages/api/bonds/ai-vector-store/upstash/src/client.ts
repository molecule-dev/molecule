/**
 * Upstash Vector HTTP client — a thin `fetch` wrapper around the index REST API.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { isRecord } from './mapping.js'
import type { UpstashVectorConfig, UpstashVectorErrorBody } from './types.js'

/** Telemetry bond id reported to `trackBondFailure`. */
export const UPSTASH_VECTOR_BOND_ID = 'ai-vector-store-upstash'

/**
 * Env var holding the index's REST URL. Upstash has no shared API host (every
 * index gets its own `https://<index>-<region>-vector.upstash.io` endpoint), so
 * this variable IS the base URL — and the override for proxies or test servers.
 */
export const UPSTASH_VECTOR_URL_ENV = 'UPSTASH_VECTOR_REST_URL'

/** Env var holding the index's read-write REST token. */
export const UPSTASH_VECTOR_TOKEN_ENV = 'UPSTASH_VECTOR_REST_TOKEN'

/**
 * A failed Upstash Vector response: a non-2xx status, a 2xx body carrying an
 * `error`, or a 2xx body without the expected `result`.
 *
 * `status` is the HTTP status, `code` is a machine-readable code when the body
 * carried one, and `body` is the parsed error body. Deliberately NOT tagged
 * with `statusCode` / `errorKey`: Upstash's status describes OUR request to
 * Upstash (a 401 is a bad token, a 400 a dimension mismatch), not the caller's
 * request to the app, so the API middleware must fall through to its generic
 * 500 rather than echo it.
 */
export class UpstashVectorApiError extends Error {
  /** HTTP status of the Upstash response. */
  readonly status: number
  /** Machine-readable error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: UpstashVectorErrorBody | undefined

  /**
   * Builds the error from a failed Upstash response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (used in the message when the body had no `error`).
   */
  constructor(status: number, body: UpstashVectorErrorBody | undefined, rawBody: string) {
    const detail = body?.error ?? (rawBody.trim().slice(0, 500) || 'no response body')
    super(`Upstash Vector API error ${status}: ${detail}`)
    this.name = 'UpstashVectorApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}

/** HTTP methods this client sends. */
export type UpstashVectorMethod = 'GET' | 'POST' | 'DELETE'

/** One Upstash Vector REST call. */
export interface UpstashVectorRequest<T> {
  /** Telemetry operation name (the provider method, e.g. `'query'`). */
  operation: string
  /** HTTP method. Commands with a JSON body use `POST`, as Upstash's own SDK does. */
  method: UpstashVectorMethod
  /** Path under the index URL, already percent-encoded (e.g. `query/mol-docs`). */
  path: string
  /** JSON request body, if any. */
  body?: unknown
  /**
   * Narrows the response's `result` field to the expected shape.
   * @param result - The raw `result` value.
   * @returns The narrowed value, or `undefined` when the shape is wrong.
   */
  parse: (result: unknown) => T | undefined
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
 * Narrows a parsed response to Upstash's `{ error, status }` error shape.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): UpstashVectorErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    error: typeof parsed.error === 'string' ? parsed.error : undefined,
    status: typeof parsed.status === 'number' ? parsed.status : undefined,
    code: typeof parsed.code === 'string' ? parsed.code : undefined,
  }
}

/**
 * Resolves the index URL and token from the config, falling back to the
 * environment on each call (late secrets resolution is honored).
 * @param config - Provider configuration.
 * @returns The base URL without a trailing slash, and the token.
 */
const resolveConnection = (config: UpstashVectorConfig): { baseUrl: string; token: string } => {
  const url = config.url || process.env[UPSTASH_VECTOR_URL_ENV]
  if (!url) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'.
    throw configNotConfiguredError(UPSTASH_VECTOR_URL_ENV, 'vector search')
  }
  const token = config.token || process.env[UPSTASH_VECTOR_TOKEN_ENV]
  if (!token) {
    throw configNotConfiguredError(UPSTASH_VECTOR_TOKEN_ENV, 'vector search')
  }
  if (!/^https?:\/\/[^/]/i.test(url)) {
    throw new TypeError(
      `${UPSTASH_VECTOR_URL_ENV} must be the index's full REST URL starting with https:// ` +
        '(Upstash Console → Vector → your index → Connect), e.g. https://your-index-12345-us1-vector.upstash.io',
    )
  }
  return { baseUrl: url.replace(/\/+$/, ''), token }
}

/**
 * Sends one request to the Upstash Vector REST API and returns its narrowed
 * `result`. Every vendor failure (network error, non-2xx status, `error` body,
 * malformed body) is reported through `trackBondFailure` before it is thrown;
 * a missing secret throws `configNotConfiguredError` without a request.
 *
 * @param config - Provider configuration (url/token override the environment).
 * @param request - The call to make.
 * @returns The response's `result`, narrowed by `request.parse`.
 */
export async function upstashRequest<T>(
  config: UpstashVectorConfig,
  request: UpstashVectorRequest<T>,
): Promise<T> {
  const { baseUrl, token } = resolveConnection(config)
  const { operation } = request

  let response: Response
  let text: string
  try {
    response = await fetch(`${baseUrl}/${request.path}`, {
      method: request.method,
      // Never follow a redirect: it would replay the bearer token to another host.
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(request.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
    })
    text = await response.text()
  } catch (error) {
    trackBondFailure({ bond: UPSTASH_VECTOR_BOND_ID, operation, error })
    throw error
  }

  const parsed = parseJson(text)
  const errorBody = toErrorBody(parsed)

  if (!response.ok || errorBody?.error !== undefined) {
    trackBondFailure({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation,
      error: { name: `UpstashVectorHttp${response.status}` },
    })
    throw new UpstashVectorApiError(response.status, errorBody, text)
  }

  const result = isRecord(parsed) ? request.parse(parsed.result) : undefined
  if (result === undefined) {
    trackBondFailure({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation,
      error: { name: 'UpstashVectorInvalidResponse' },
    })
    throw new UpstashVectorApiError(
      response.status,
      errorBody,
      `unexpected response body: ${text.trim() || 'no response body'}`,
    )
  }
  return result
}
