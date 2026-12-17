/**
 * The error thrown for a non-2xx response from the Segment HTTP Tracking API.
 *
 * @module
 */

import type { SegmentErrorBody } from './types.js'

/**
 * A non-2xx response from the Segment HTTP Tracking API, after any retries.
 *
 * `status` is the HTTP status, `code` is the machine-readable `code` from the
 * error body when Segment sent one, and `body` is the parsed error body.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: Segment's status
 * describes OUR request to Segment (a 401 is a bad write key, a 400 an
 * oversized or malformed payload), not the caller's request to the app, so the
 * API middleware must fall through to its generic 500 rather than echo it.
 */
export class SegmentApiError extends Error {
  /** HTTP status of the Segment response. */
  readonly status: number
  /** The `code` from Segment's error body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: SegmentErrorBody | undefined

  /**
   * Builds the error from a non-2xx Segment response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   */
  constructor(status: number, body: SegmentErrorBody | undefined, rawBody: string) {
    const detail = body?.message ?? (rawBody.trim().slice(0, 500) || 'no response body')
    super(`Segment API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'SegmentApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}
