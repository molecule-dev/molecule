/**
 * The errors a rejected or unreadable Amazon Bedrock call raises inside the bond.
 *
 * @module
 */

import type { BedrockErrorBody } from './types.js'

/** The longest slice of a non-JSON error body kept in the message. */
const MAX_RAW_DETAIL_LENGTH = 500

/**
 * A non-2xx response from the Amazon Bedrock Runtime API.
 *
 * `status` is the HTTP status, `code` is the AWS error type (from the
 * `x-amzn-ErrorType` header or the body's `__type`, e.g. `ThrottlingException`,
 * `ValidationException`, `AccessDeniedException`) and `body` is the parsed
 * error body. Deliberately NOT tagged with `statusCode` / `errorKey`: the status
 * describes OUR request to AWS (a 403 is a bad signature or a missing IAM
 * permission), not the caller's request to the app, so the API middleware must
 * fall through to its generic 500 rather than echo it.
 */
export class BedrockApiError extends Error {
  /** HTTP status of the Bedrock response. */
  readonly status: number
  /** The AWS error type, when the response named one. */
  readonly code: string | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: BedrockErrorBody | undefined
  /** Seconds the service asked to wait before retrying (`retry-after`), when it said. */
  readonly retryAfterSeconds: number | undefined

  /**
   * Builds the error from a non-2xx Bedrock response.
   * @param status - HTTP status of the response.
   * @param code - The AWS error type, when known.
   * @param body - The parsed error body, if the response was JSON.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   * @param retryAfterSeconds - The parsed `retry-after` header, when present and valid.
   */
  constructor(
    status: number,
    code: string | undefined,
    body: BedrockErrorBody | undefined,
    rawBody: string,
    retryAfterSeconds?: number,
  ) {
    const detail =
      body?.message ?? (rawBody.trim().slice(0, MAX_RAW_DETAIL_LENGTH) || 'no response body')
    super(`Amazon Bedrock API error ${status}${code ? ` (${code})` : ''}: ${detail}`)
    this.name = 'BedrockApiError'
    this.status = status
    this.code = code
    this.body = body
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/**
 * A ConverseStream body that broke the AWS EventStream framing: a prelude or
 * message checksum that does not match, an impossible length, a header of an
 * unknown type, an event payload that is not JSON, or a stream that ended
 * inside a frame. Like {@link BedrockApiError}, deliberately NOT tagged with
 * `statusCode` / `errorKey`.
 */
export class BedrockEventStreamError extends Error {
  /**
   * Builds the error.
   * @param message - What was wrong with the stream.
   */
  constructor(message: string) {
    super(message)
    this.name = 'BedrockEventStreamError'
  }
}
