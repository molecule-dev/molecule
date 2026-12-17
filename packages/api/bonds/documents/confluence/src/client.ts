/**
 * Confluence HTTP client — a thin `fetch` wrapper around the Confluence Cloud
 * REST API (v2 for pages and spaces, v1 for CQL search).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly.
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import type {
  ConfluenceMethod,
  ConfluenceRequestConfig,
  ConfluenceSendOptions,
  ConfluenceSendResult,
} from './types.js'

/** How long one request may take before it is aborted, in milliseconds. */
export const CONFLUENCE_TIMEOUT_MS = 15_000

/**
 * Confluence gave no usable answer: a non-2xx response, a network failure or
 * timeout, a body that is not what the endpoint returns, or a page the bond
 * may not change (outside `CONFLUENCE_SPACE_ID`, archived, or edited since a
 * cursor was issued).
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is Confluence's error code when the body carried one (v2: `NOT_FOUND`,
 * `INVALID_REQUEST_PARAMETER`, …) or the bond's own code (`PAGE_OUTSIDE_SPACE`,
 * `PAGE_ARCHIVED`, `PAGE_CHANGED`), and `body` is the parsed response body.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: Confluence's status
 * describes OUR request to Confluence (a 401 is a bad token), not the
 * caller's request to the app, so the API middleware must fall through to
 * its generic 500.
 */
export class ConfluenceApiError extends Error {
  /** HTTP status of the Confluence response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Confluence's error code from the body, or the bond's own code, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a request that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The response status, error code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - The error code, if known.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'ConfluenceApiError'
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
 * Reads Confluence's error code and message from an error body: v2
 * `{ errors: [{ status, code, title, detail }] }` or v1
 * `{ statusCode, message }`.
 * @param parsed - The parsed response body.
 * @returns The error code and message, when present.
 */
const errorOf = (parsed: unknown): { code?: string; message?: string } => {
  if (!isRecord(parsed)) return {}
  if (Array.isArray(parsed.errors) && isRecord(parsed.errors[0])) {
    const first = parsed.errors[0]
    const code = typeof first.code === 'string' && first.code ? first.code : undefined
    const message = [first.title, first.detail]
      .filter((part): part is string => typeof part === 'string' && part !== '')
      .join(': ')
    return { ...(code ? { code } : {}), ...(message ? { message } : {}) }
  }
  return typeof parsed.message === 'string' && parsed.message ? { message: parsed.message } : {}
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the token or request content.
 * @param operation - The `DocumentsProvider` operation that failed.
 * @param failure - The failure class (e.g. `ConfluenceHttp401`, `ConfluenceTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const confluenceFailure = (
  operation: string,
  failure: string,
  error: ConfluenceApiError,
): ConfluenceApiError => {
  trackBondFailure({
    bond: 'documents-confluence',
    operation,
    error: { name: failure },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Sends one request and returns its outcome WITHOUT reporting a failure, so a
 * caller can treat an expected answer (a 404 on a read) as a result. Use
 * `confluenceRequest()` everywhere else.
 *
 * The token travels in the `Authorization` header (HTTP Basic), never the
 * URL; redirects are refused, so it is never replayed to another host.
 *
 * @param config - The configuration resolved for this call.
 * @param method - The HTTP method.
 * @param path - The endpoint path after the API base, built from validated ids only.
 * @param options - The API, query parameters and JSON body.
 * @returns The JSON object Confluence answered with, or the error and its failure class.
 */
export async function confluenceSend(
  config: ConfluenceRequestConfig,
  method: ConfluenceMethod,
  path: string,
  options: ConfluenceSendOptions = {},
): Promise<ConfluenceSendResult> {
  const base = options.api === 'search' ? config.searchBaseUrl : config.baseUrl
  const query = options.query?.toString()
  const url = `${base}${path}${query ? `?${query}` : ''}`
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: config.authorization,
  }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'

  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method,
      redirect: 'error',
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(CONFLUENCE_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    return {
      ok: false,
      failure: timedOut ? 'ConfluenceTimeout' : 'ConfluenceNetworkError',
      error: new ConfluenceApiError(
        timedOut
          ? `Confluence request timed out after ${CONFLUENCE_TIMEOUT_MS} ms`
          : 'Confluence request failed before a response arrived',
        { cause: error },
      ),
    }
  }

  const parsed = parseJson(text)
  const body = parsed ?? (text.slice(0, 500) || undefined)

  if (!response.ok) {
    const { code, message } = errorOf(parsed)
    const suffix = `${code ? ` (${code})` : ''}${message ? `: ${message.slice(0, 300)}` : ''}`
    return {
      ok: false,
      failure: `ConfluenceHttp${response.status}`,
      error: new ConfluenceApiError(`Confluence API error ${response.status}${suffix}`, {
        status: response.status,
        code,
        body,
      }),
    }
  }

  if (text.trim() === '') return { ok: true, status: response.status, data: {} }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      failure: 'ConfluenceInvalidResponse',
      error: new ConfluenceApiError('Confluence returned a body that is not a JSON object', {
        status: response.status,
        body,
      }),
    }
  }
  return { ok: true, status: response.status, data: parsed }
}

/**
 * Sends one request and returns Confluence's JSON answer; any failure is
 * reported through `trackBondFailure` and thrown.
 *
 * @param config - The configuration resolved for this call.
 * @param method - The HTTP method.
 * @param path - The endpoint path after the API base, built from validated ids only.
 * @param operation - The `DocumentsProvider` operation, reported with any failure.
 * @param options - The API, query parameters and JSON body.
 * @returns The JSON object Confluence answered with (`{}` for an empty body).
 * @throws {ConfluenceApiError} When Confluence gave no usable answer.
 */
export async function confluenceRequest(
  config: ConfluenceRequestConfig,
  method: ConfluenceMethod,
  path: string,
  operation: string,
  options: ConfluenceSendOptions = {},
): Promise<Record<string, unknown>> {
  const result = await confluenceSend(config, method, path, options)
  if (!result.ok) throw confluenceFailure(operation, result.failure, result.error)
  return result.data
}
