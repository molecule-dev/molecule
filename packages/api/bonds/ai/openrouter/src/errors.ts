/**
 * The error a rejected OpenRouter request throws.
 *
 * @module
 */

import type { OpenRouterErrorBody } from './types.js'

/** The longest slice of a non-JSON error body kept in the message. */
const MAX_RAW_DETAIL_LENGTH = 500

/**
 * A non-2xx response from the OpenRouter API.
 *
 * `status` is the HTTP status, `code` is OpenRouter's error code as a string
 * (usually the status itself, e.g. `'402'` for insufficient credits; an
 * upstream's own code when OpenRouter forwards one) and `body` is the parsed
 * `error` object, including its `metadata`. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: OpenRouter's status describes OUR request to
 * OpenRouter (a 401 is a bad key, a 402 an empty credit balance), not the
 * caller's request to the app, so the API middleware must fall through to its
 * generic 500 rather than echo it.
 */
export class OpenRouterApiError extends Error {
  /** HTTP status of the OpenRouter response. */
  readonly status: number
  /** OpenRouter's error code from the body, as a string, when present. */
  readonly code: string | undefined
  /** The parsed `error` object, when the response was JSON. */
  readonly body: OpenRouterErrorBody | undefined
  /** Seconds OpenRouter asked to wait before retrying (`retry-after`), when it said. */
  readonly retryAfterSeconds: number | undefined

  /**
   * Builds the error from a non-2xx OpenRouter response.
   * @param status - HTTP status of the response.
   * @param body - The parsed `error` object, if the response was JSON.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   * @param retryAfterSeconds - The parsed `retry-after` header, when present and valid.
   */
  constructor(
    status: number,
    body: OpenRouterErrorBody | undefined,
    rawBody: string,
    retryAfterSeconds?: number,
  ) {
    const code = body?.code === undefined ? undefined : String(body.code)
    const detail =
      body?.message ?? (rawBody.trim().slice(0, MAX_RAW_DETAIL_LENGTH) || 'no response body')
    super(`OpenRouter API error ${status}${code ? ` (${code})` : ''}: ${detail}`)
    this.name = 'OpenRouterApiError'
    this.status = status
    this.code = code
    this.body = body
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/**
 * A 2xx OpenRouter response whose body could not be used — not JSON (a
 * proxy's interstitial page), or JSON without the fields the call needs.
 * Like {@link OpenRouterApiError}, deliberately NOT tagged with `statusCode` /
 * `errorKey`, so the API middleware answers with its generic 500.
 */
export class OpenRouterResponseError extends Error {
  /** HTTP status of the OpenRouter response. */
  readonly status: number

  /**
   * Builds the error for an unusable success body.
   * @param status - HTTP status of the response.
   * @param message - What was wrong with the body.
   */
  constructor(status: number, message: string) {
    super(message)
    this.name = 'OpenRouterResponseError'
    this.status = status
  }
}
