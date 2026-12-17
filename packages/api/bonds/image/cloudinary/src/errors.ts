/**
 * Cloudinary HTTP error type.
 *
 * @module
 */

import type { CloudinaryOperation } from './types.js'

/**
 * Cloudinary's error body, normalized. The REST API answers
 * `{ "error": { "message": "…" } }`; the delivery CDN explains a failure in
 * the `X-Cld-Error` response header instead.
 */
export interface CloudinaryErrorBody {
  /** Cloudinary's error message, when the response carried one. */
  message: string | undefined

  /** Cloudinary's machine-readable error code (`error.code`), when present. */
  code: string | undefined
}

/** Longest response excerpt kept in an error message. */
const MAX_DETAIL_LENGTH = 300

/**
 * A non-2xx response from Cloudinary.
 *
 * `status` is the HTTP status, `code` is Cloudinary's `error.code` when the
 * body carried one, `body` is the normalized error body and `operation` names
 * the call that failed. Deliberately NOT tagged with `statusCode` /
 * `errorKey`: Cloudinary's status describes OUR request to Cloudinary (a 401
 * is a bad key or signature, a 420 a rate limit), not the caller's request to
 * the app, so the API middleware must fall through to its generic 500 rather
 * than echo it.
 */
export class CloudinaryApiError extends Error {
  /** HTTP status of the Cloudinary response. */
  readonly status: number
  /** Cloudinary's error code from the body, when present. */
  readonly code: string | undefined
  /** The normalized error body, when the response explained the failure. */
  readonly body: CloudinaryErrorBody | undefined
  /** The Cloudinary call that failed. */
  readonly operation: CloudinaryOperation

  /**
   * Builds the error from a non-2xx Cloudinary response.
   * @param operation - The Cloudinary call that failed.
   * @param status - HTTP status of the response.
   * @param body - The normalized error body, if the response explained the failure.
   * @param rawBody - The raw response text (used in the message when there was no error message).
   */
  constructor(
    operation: CloudinaryOperation,
    status: number,
    body: CloudinaryErrorBody | undefined,
    rawBody: string,
  ) {
    const detail =
      body?.message ?? (rawBody.trim().slice(0, MAX_DETAIL_LENGTH) || 'no response body')
    super(`Cloudinary ${operation} failed with HTTP ${status}: ${detail}`)
    this.name = 'CloudinaryApiError'
    this.status = status
    this.code = body?.code
    this.body = body
    this.operation = operation
  }
}
