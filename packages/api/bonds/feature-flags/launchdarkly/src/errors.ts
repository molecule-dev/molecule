/**
 * The error a failed LaunchDarkly request raises.
 *
 * @module
 */

import type { LaunchDarklyErrorBody } from './types.js'

/** The most of a non-JSON response body that an error message quotes. */
const MAX_QUOTED_BODY = 300

/**
 * A LaunchDarkly response this bond could not use: a non-2xx status from the
 * SDK polling endpoint or the REST API, or a 2xx whose body was not the
 * expected JSON (`code` is then `invalid_response`).
 *
 * `status` is the HTTP status, `code` is LaunchDarkly's error class
 * (`unauthorized`, `not_found`, `invalid_request`, `rate_limited`, …) when the
 * body carried one, and `body` is the parsed error body. Deliberately NOT
 * tagged with `statusCode` / `errorKey`: LaunchDarkly's status describes OUR
 * request to LaunchDarkly (a 401 is a bad key, a 404 an unknown project or
 * flag), not the caller's request to the app, so the API middleware must fall
 * through to its generic 500 rather than echo it.
 */
export class LaunchDarklyApiError extends Error {
  /** HTTP status of the LaunchDarkly response. */
  readonly status: number
  /** LaunchDarkly's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: LaunchDarklyErrorBody | undefined

  /**
   * Builds the error from a LaunchDarkly response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (quoted in the message when the body carried no message).
   */
  constructor(status: number, body: LaunchDarklyErrorBody | undefined, rawBody: string) {
    const detail = body?.message ?? (rawBody.trim().slice(0, MAX_QUOTED_BODY) || 'no response body')
    super(`LaunchDarkly API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'LaunchDarklyApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}
