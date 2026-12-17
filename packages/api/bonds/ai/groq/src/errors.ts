/**
 * The error a rejected Groq request throws.
 *
 * @module
 */

import type { GroqErrorBody } from './types.js'

/** The longest slice of a non-JSON error body kept in the message. */
const MAX_RAW_DETAIL_LENGTH = 500

/**
 * A non-2xx response from the Groq API.
 *
 * `status` is the HTTP status, `code` is Groq's machine-readable error code
 * (e.g. `rate_limit_exceeded`, `model_not_found`, `tool_use_failed`; the
 * broader `type` when the body carried no code) and `body` is the parsed
 * `error` object. Deliberately NOT tagged with `statusCode` / `errorKey`:
 * Groq's status describes OUR request to Groq (a 401 is a bad key, a 429 our
 * account's limit), not the caller's request to the app, so the API
 * middleware must fall through to its generic 500 rather than echo it.
 */
export class GroqApiError extends Error {
  /** HTTP status of the Groq response. */
  readonly status: number
  /** Groq's error code (or its error type) from the body, when present. */
  readonly code: string | undefined
  /** The parsed `error` object, when the response was JSON. */
  readonly body: GroqErrorBody | undefined
  /** Seconds Groq asked to wait before retrying (`retry-after`), when it said. */
  readonly retryAfterSeconds: number | undefined

  /**
   * Builds the error from a non-2xx Groq response.
   * @param status - HTTP status of the response.
   * @param body - The parsed `error` object, if the response was JSON.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   * @param retryAfterSeconds - The parsed `retry-after` header, when present and valid.
   */
  constructor(
    status: number,
    body: GroqErrorBody | undefined,
    rawBody: string,
    retryAfterSeconds?: number,
  ) {
    const code = body?.code ?? body?.type
    const detail =
      body?.message ?? (rawBody.trim().slice(0, MAX_RAW_DETAIL_LENGTH) || 'no response body')
    super(`Groq API error ${status}${code ? ` (${code})` : ''}: ${detail}`)
    this.name = 'GroqApiError'
    this.status = status
    this.code = code
    this.body = body
    this.retryAfterSeconds = retryAfterSeconds
  }
}
