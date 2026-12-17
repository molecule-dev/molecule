/**
 * The error a failed Deepgram call throws.
 *
 * @module
 */

import type { DeepgramErrorBody } from './types.js'

/**
 * A Deepgram call that failed at the vendor boundary.
 *
 * - `status` is the HTTP status of Deepgram's response, or `0` when no response
 *   arrived (DNS, connection refused, TLS — the original error is `cause`).
 * - `code` is Deepgram's error code (`err_code` / `category`, e.g. `INVALID_AUTH`)
 *   when the body carried one, the low-level network code (e.g. `ECONNREFUSED`)
 *   when `status` is `0`, or this package's own code for a malformed success
 *   response: `INVALID_RESPONSE` (the body was not the JSON Deepgram documents) or
 *   `NO_SPEAKER_LABELS` (`diarize` got words without speaker labels).
 * - `body` is the parsed error body when Deepgram sent JSON.
 *
 * Deliberately NOT tagged with `statusCode` / `errorKey`: Deepgram's status
 * describes OUR request to Deepgram (a 401 is a bad key, a 402 an empty balance),
 * not the caller's request to the app, so API middleware answers its generic 500
 * instead of echoing it.
 */
export class DeepgramApiError extends Error {
  /** HTTP status of Deepgram's response, or `0` when no response arrived. */
  readonly status: number
  /** Deepgram's error code, the network error code, or this package's own code. */
  readonly code: string | undefined
  /** The parsed error body, when Deepgram answered with JSON. */
  readonly body: DeepgramErrorBody | undefined
  /** Deepgram's `request_id` for the failed call, when the body carried one. */
  readonly requestId: string | undefined

  /**
   * Builds the error.
   *
   * @param init - The failure details.
   * @param init.status - HTTP status, or `0` when no response arrived.
   * @param init.message - Human-readable message.
   * @param init.code - Machine-readable code, when known.
   * @param init.body - The parsed error body, when Deepgram sent JSON.
   * @param init.cause - The underlying error (network failures).
   */
  constructor(init: {
    status: number
    message: string
    code?: string
    body?: DeepgramErrorBody
    cause?: unknown
  }) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'DeepgramApiError'
    this.status = init.status
    this.code = init.code
    this.body = init.body
    this.requestId = init.body?.request_id
  }
}
