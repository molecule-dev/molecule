/**
 * Sanity HTTP Query API client — a thin `fetch` wrapper around
 * `GET /v<version>/data/query/<dataset>`.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly.
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import { resolveSanityRequestConfig } from './config.js'
import type { GroqQuery, SanityQueryContext } from './types.js'

/** How long one query may take before it is aborted, in milliseconds. */
export const SANITY_TIMEOUT_MS = 10_000

/**
 * The longest GET URL the client sends; longer queries are POSTed instead
 * (Sanity accepts GET URLs up to about 11 kB).
 */
export const SANITY_MAX_GET_URL_LENGTH = 10_000

/**
 * Sanity gave no answer to a query: a non-2xx response, a network failure or
 * timeout, or a body that is not a query result.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is Sanity's error type when the body carried one (e.g. `queryParseError`,
 * `Unauthorized`), and `body` is the parsed response body. Deliberately NOT
 * tagged with `statusCode` / `errorKey`: Sanity's status describes OUR
 * request to Sanity (a 401 is a bad token), not the caller's request to the
 * app, so the API middleware must fall through to its generic 500.
 */
export class SanityApiError extends Error {
  /** HTTP status of the Sanity response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Sanity's error type from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a query that produced no result.
   * @param message - What went wrong.
   * @param details - The response status, error type, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Sanity's error type, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'SanityApiError'
    this.status = details.status
    this.code = details.code
    this.body = details.body
  }
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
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
 * Reads Sanity's error type and description from an error body. Query errors
 * look like `{ error: { type, description } }`; auth and routing errors like
 * `{ error: 'Unauthorized', message }`.
 * @param parsed - The parsed response body.
 * @returns The error type and description, when present.
 */
const errorOf = (parsed: unknown): { code?: string; description?: string } => {
  if (!isRecord(parsed)) return {}
  const { error, message } = parsed
  if (isRecord(error)) {
    return {
      ...(typeof error.type === 'string' ? { code: error.type } : {}),
      ...(typeof error.description === 'string' ? { description: error.description } : {}),
    }
  }
  return {
    ...(typeof error === 'string' ? { code: error } : {}),
    ...(typeof message === 'string' ? { description: message } : {}),
  }
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the token or query values.
 * @param operation - The `CmsProvider` operation that failed.
 * @param name - The failure class (e.g. `SanityHttp401`, `SanityTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const sanityFailure = (
  operation: string,
  name: string,
  error: SanityApiError,
): SanityApiError => {
  trackBondFailure({
    bond: 'cms-sanity',
    operation,
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Runs one parameterized GROQ query and returns its `result`.
 *
 * The environment is read INSIDE the call (see `resolveSanityRequestConfig`).
 * Parameters are sent as `$name=<JSON>` query parameters, or in a JSON body
 * when the GET URL would be too long; either way they stay data.
 *
 * @param groq - The query text and its parameters.
 * @param context - Whether to read drafts, and the operation for telemetry.
 * @returns The query's `result` (a document, `null`, an array or an object).
 * @throws {Error} A tagged config error when a setting is missing or malformed.
 * @throws {SanityApiError} When Sanity gave no result (non-2xx, network
 *   failure, timeout, or an unreadable body).
 */
export async function sanityQuery(groq: GroqQuery, context: SanityQueryContext): Promise<unknown> {
  const config = resolveSanityRequestConfig(context.preview)

  const search = new URLSearchParams({ query: groq.query, perspective: config.perspective })
  for (const [name, value] of Object.entries(groq.params)) {
    search.append(`$${name}`, JSON.stringify(value))
  }
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (config.token) headers.Authorization = `Bearer ${config.token}`

  const getUrl = `${config.endpoint}?${search.toString()}`
  const usePost = getUrl.length > SANITY_MAX_GET_URL_LENGTH
  const url = usePost
    ? `${config.endpoint}?${new URLSearchParams({ perspective: config.perspective }).toString()}`
    : getUrl
  const init: RequestInit = usePost
    ? {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: groq.query, params: groq.params }),
      }
    : { method: 'GET', headers }

  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(SANITY_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw sanityFailure(
      context.operation,
      timedOut ? 'SanityTimeout' : 'SanityNetworkError',
      new SanityApiError(
        timedOut
          ? `Sanity query timed out after ${SANITY_TIMEOUT_MS} ms`
          : 'Sanity query failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const body = parsed ?? (text.slice(0, 500) || undefined)

  if (!response.ok) {
    const { code, description } = errorOf(parsed)
    const suffix = `${code ? ` (${code})` : ''}${description ? `: ${description.slice(0, 300)}` : ''}`
    throw sanityFailure(
      context.operation,
      `SanityHttp${response.status}`,
      new SanityApiError(`Sanity API error ${response.status}${suffix}`, {
        status: response.status,
        code,
        body,
      }),
    )
  }

  if (!isRecord(parsed) || !('result' in parsed)) {
    throw sanityFailure(
      context.operation,
      'SanityInvalidResponse',
      new SanityApiError('Sanity returned a body that is not a query result', {
        status: response.status,
        body,
      }),
    )
  }

  return parsed.result
}
