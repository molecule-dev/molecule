/**
 * Notion HTTP client — a thin `fetch` wrapper around the Notion REST API.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly.
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import { NOTION_VERSION, resolveNotionConfig } from './config.js'
import type { NotionMethod, NotionSendOptions, NotionSendResult } from './types.js'

/** How long one request may take before it is aborted, in milliseconds. */
export const NOTION_TIMEOUT_MS = 15_000

/**
 * Notion gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the endpoint returns.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is Notion's error code when the body carried one (e.g. `unauthorized`,
 * `restricted_resource`, `object_not_found`, `validation_error`,
 * `rate_limited`, `conflict_error`), and `body` is the parsed response body.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: Notion's status
 * describes OUR request to Notion (a 401 is a bad key), not the caller's
 * request to the app, so the API middleware must fall through to its generic 500.
 */
export class NotionApiError extends Error {
  /** HTTP status of the Notion response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Notion's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a request that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The response status, error code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Notion's error code, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'NotionApiError'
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
 * Reads Notion's error code and message from an error body
 * (`{ object: 'error', status, code, message, request_id }`).
 * @param parsed - The parsed response body.
 * @returns The error code and message, when present.
 */
const errorOf = (parsed: unknown): { code?: string; message?: string } => {
  if (!isRecord(parsed)) return {}
  return {
    ...(typeof parsed.code === 'string' && parsed.code ? { code: parsed.code } : {}),
    ...(typeof parsed.message === 'string' && parsed.message ? { message: parsed.message } : {}),
  }
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the key or request content.
 * @param operation - The `DocumentsProvider` operation that failed.
 * @param failure - The failure class (e.g. `NotionHttp401`, `NotionTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const notionFailure = (
  operation: string,
  failure: string,
  error: NotionApiError,
): NotionApiError => {
  trackBondFailure({
    bond: 'documents-notion',
    operation,
    error: { name: failure },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Sends one request and returns its outcome WITHOUT reporting a failure, so a
 * caller can treat an expected answer (a 404 on a read) as a result. Use
 * `notionRequest()` everywhere else.
 *
 * The environment is read INSIDE the call (see `resolveNotionConfig`). The key
 * travels in the `Authorization` header, never the URL; redirects are refused.
 *
 * @param method - The HTTP method.
 * @param path - The endpoint path after the base URL, built from validated ids only.
 * @param options - Query parameters and JSON body.
 * @returns The JSON object Notion answered with, or the error and its failure class.
 * @throws {Error} A tagged config error when a setting is missing or malformed.
 */
export async function notionSend(
  method: NotionMethod,
  path: string,
  options: NotionSendOptions = {},
): Promise<NotionSendResult> {
  const config = resolveNotionConfig()
  const query = options.query?.toString()
  const url = `${config.baseUrl}${path}${query ? `?${query}` : ''}`
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${config.apiKey}`,
    'Notion-Version': NOTION_VERSION,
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
      signal: AbortSignal.timeout(NOTION_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    return {
      ok: false,
      failure: timedOut ? 'NotionTimeout' : 'NotionNetworkError',
      error: new NotionApiError(
        timedOut
          ? `Notion request timed out after ${NOTION_TIMEOUT_MS} ms`
          : 'Notion request failed before a response arrived',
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
      failure: `NotionHttp${response.status}`,
      error: new NotionApiError(`Notion API error ${response.status}${suffix}`, {
        status: response.status,
        code,
        body,
      }),
    }
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      failure: 'NotionInvalidResponse',
      error: new NotionApiError('Notion returned a body that is not a JSON object', {
        status: response.status,
        body,
      }),
    }
  }
  return { ok: true, status: response.status, data: parsed }
}

/**
 * Sends one request and returns Notion's JSON answer; any failure is reported
 * through `trackBondFailure` and thrown.
 *
 * @param method - The HTTP method.
 * @param path - The endpoint path after the base URL, built from validated ids only.
 * @param operation - The `DocumentsProvider` operation, reported with any failure.
 * @param options - Query parameters and JSON body.
 * @returns The JSON object Notion answered with.
 * @throws {Error} A tagged config error when a setting is missing or malformed.
 * @throws {NotionApiError} When Notion gave no usable answer.
 */
export async function notionRequest(
  method: NotionMethod,
  path: string,
  operation: string,
  options: NotionSendOptions = {},
): Promise<Record<string, unknown>> {
  const result = await notionSend(method, path, options)
  if (!result.ok) throw notionFailure(operation, result.failure, result.error)
  return result.data
}
