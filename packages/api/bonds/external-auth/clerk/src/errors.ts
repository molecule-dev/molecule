/**
 * Errors of the Clerk external-auth bond.
 *
 * @module
 */

import type { ClerkErrorBody } from './types.js'

/** The longest slice of a non-JSON response body quoted in an error message. */
const MAX_RAW_DETAIL_LENGTH = 500

/**
 * A response from Clerk this bond could not use: a non-2xx status, or a 2xx whose body is not what
 * the endpoint documents.
 *
 * `status` is the HTTP status, `code` is Clerk's machine-readable code of the first error in the
 * body (e.g. `resource_not_found`, `authentication_invalid`, `too_many_requests`) when it carried
 * one, and `body` is the parsed error body. Deliberately NOT tagged with `statusCode` /
 * `errorKey`: Clerk's status describes OUR request to Clerk (a 401 is a bad secret key, a 429 our
 * rate limit), not the caller's request to the app, so the API middleware must fall through to
 * its generic 500 rather than echo it.
 */
export class ClerkApiError extends Error {
  /** HTTP status of the Clerk response. */
  readonly status: number
  /** Clerk's code of the first error in the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was Clerk's JSON error shape. */
  readonly body: ClerkErrorBody | undefined

  /**
   * Builds the error from a Clerk response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was Clerk's JSON error shape.
   * @param rawBody - The raw response text, or a description of what was wrong with a 2xx body. Used in the message when `body` has no error entry.
   */
  constructor(status: number, body: ClerkErrorBody | undefined, rawBody: string) {
    const first = body?.errors[0]
    const detail =
      first?.long_message ??
      first?.message ??
      (rawBody.trim().slice(0, MAX_RAW_DETAIL_LENGTH) || 'no response body')
    super(`Clerk API error ${status}${first?.code ? ` (${first.code})` : ''}: ${detail}`)
    this.name = 'ClerkApiError'
    this.status = status
    this.code = first?.code
    this.body = body
  }
}
