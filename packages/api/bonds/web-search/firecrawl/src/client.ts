/**
 * Firecrawl API constants and the error thrown for a failed vendor request.
 *
 * @module
 */

import type { FirecrawlErrorBody } from './types.js'

/** Firecrawl's REST API base URL (v1). Override with `FIRECRAWL_BASE_URL`. */
export const FIRECRAWL_DEFAULT_BASE_URL = 'https://api.firecrawl.dev/v1'

/** The longest slice of a non-JSON response body quoted in an error message. */
const MAX_RAW_BODY_CHARS = 200

/**
 * A failed response from the Firecrawl API: a non-2xx status, a 2xx with
 * `success: false`, or a 2xx whose body is not JSON.
 *
 * `status` is the HTTP status, `code` is Firecrawl's machine-readable error
 * code when the body carried one, and `body` is the parsed error body.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: Firecrawl's status
 * describes OUR request to Firecrawl (401 a bad key, 402 no credits left, 429
 * rate limited), not the caller's request to the app, so the API middleware
 * must fall through to its generic 500 rather than echo it.
 */
export class FirecrawlApiError extends Error {
  /** HTTP status of the Firecrawl response. */
  readonly status: number
  /** Firecrawl's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: FirecrawlErrorBody | undefined

  /**
   * Builds the error from a failed Firecrawl response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (quoted, truncated, when the body was not JSON).
   */
  constructor(status: number, body: FirecrawlErrorBody | undefined, rawBody: string) {
    const detail =
      body?.error ?? (rawBody.trim().slice(0, MAX_RAW_BODY_CHARS) || 'no response body')
    super(`Firecrawl API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'FirecrawlApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}
