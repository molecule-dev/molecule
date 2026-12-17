/**
 * fal.ai provider error.
 *
 * @module
 */

import type { FalErrorBody, FalImageErrorDetails } from './types.js'

/**
 * A fal request that failed: a non-2xx answer (`status` is fal's HTTP status,
 * `code` its `error_type`/`type` or first validation issue type, `body` the
 * parsed error body), a network failure or timeout (`status` 0, `code`
 * `network_error` / `timeout`), or a 2xx answer this bond cannot use
 * (`status` 502 or 422, see {@link FalImageErrorDetails}). `requestId` is set
 * once the queue has assigned one.
 *
 * Deliberately NOT tagged with `statusCode` / `errorKey`: fal's status
 * describes OUR request to fal (a 401 is a bad key, a 422 a bad model input),
 * not the caller's request to the app, so the API middleware falls through to
 * its generic 500 instead of echoing it.
 */
export class FalImageError extends Error {
  /** HTTP status from fal (0 = unreachable or timed out; 502/422 = unusable 2xx answer). */
  readonly status: number
  /** Error category from fal or this bond, when known. */
  readonly code: string | undefined
  /** The parsed error body, when fal sent JSON. */
  readonly body: FalErrorBody | undefined
  /** The queue request id, when fal assigned one. */
  readonly requestId: string | undefined

  /**
   * Creates the error.
   *
   * @param message - Human-readable message.
   * @param details - Status, code, parsed body, request id and cause.
   */
  constructor(message: string, details: FalImageErrorDetails) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'FalImageError'
    this.status = details.status
    this.code = details.code
    this.body = details.body
    this.requestId = details.requestId
  }
}
