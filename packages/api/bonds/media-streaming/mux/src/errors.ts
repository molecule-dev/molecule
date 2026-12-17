/**
 * Error classes thrown by the Mux bond.
 *
 * None of them carries `statusCode` / `errorKey`: a Mux status describes OUR
 * request to Mux (a 401 is a bad token, a 404 a wrong asset ID), not the
 * caller's request to the app, so API middleware falls through to its generic
 * 500 instead of echoing Mux's status to the client.
 *
 * @module
 */

/** Longest response excerpt kept in an error message. */
const MAX_DETAIL_LENGTH = 500

/** The parsed error body of a non-2xx Mux response. */
export interface MuxErrorBody {
  /** Mux's machine-readable error type (e.g. `invalid_parameters`, `not_found`), when present. */
  type: string | undefined

  /** Human-readable error messages from the body. */
  messages: string[]
}

/**
 * A non-2xx response from Mux — the REST API, the playback CDN, or the
 * direct-upload URL (`service` names which).
 */
export class MuxApiError extends Error {
  /** HTTP status of the Mux response. */
  readonly status: number

  /** Mux's error type from the body, when present. */
  readonly code: string | undefined

  /** The parsed error body, when the response was JSON in a Mux error shape. */
  readonly body: MuxErrorBody | undefined

  /** Which Mux service answered: `'Mux API'`, `'Mux playback'` or `'Mux upload'`. */
  readonly service: string

  /**
   * Builds the error from a non-2xx Mux response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response carried one.
   * @param rawBody - The raw response text (used when the body had no messages).
   * @param service - Which Mux service answered. Defaults to `'Mux API'`.
   */
  constructor(
    status: number,
    body: MuxErrorBody | undefined,
    rawBody: string,
    service = 'Mux API',
  ) {
    const fromBody = body?.messages.join('; ')
    const detail = (fromBody || rawBody.trim() || 'no response body').slice(0, MAX_DETAIL_LENGTH)
    super(`${service} error ${status}${body?.type ? ` (${body.type})` : ''}: ${detail}`)
    this.name = 'MuxApiError'
    this.status = status
    this.code = body?.type
    this.body = body
    this.service = service
  }
}

/** A 2xx Mux response whose body is missing the fields this bond needs. */
export class MuxInvalidResponseError extends Error {
  /** The bond operation that received the response. */
  readonly operation: string

  /**
   * Builds the error.
   *
   * @param operation - The bond operation that received the response.
   * @param detail - What was missing or malformed.
   */
  constructor(operation: string, detail: string) {
    super(`Mux returned an unexpected response to ${operation}: ${detail}`)
    this.name = 'MuxInvalidResponseError'
    this.operation = operation
  }
}

/**
 * A direct upload that ended without an asset: Mux marked it `errored`,
 * `cancelled` or `timed_out`, or no asset appeared within the wait timeout
 * (`status` is then `'wait_timeout'`).
 */
export class MuxUploadError extends Error {
  /** The Mux direct upload ID. */
  readonly uploadId: string

  /** The upload's final status, or `'wait_timeout'`. */
  readonly status: string

  /**
   * Builds the error.
   *
   * @param uploadId - The Mux direct upload ID.
   * @param status - The upload's final status, or `'wait_timeout'`.
   * @param detail - Mux's error message or a timeout description.
   */
  constructor(uploadId: string, status: string, detail: string) {
    super(`Mux upload ${uploadId} did not produce an asset (${status}): ${detail}`)
    this.name = 'MuxUploadError'
    this.uploadId = uploadId
    this.status = status
  }
}

/** Why a webhook failed verification. */
export type MuxWebhookFailureReason =
  | 'missing_header'
  | 'malformed_header'
  | 'signature_mismatch'
  | 'timestamp_out_of_tolerance'
  | 'invalid_body'

/**
 * An incoming webhook that failed `Mux-Signature` verification or is not a
 * Mux event. Respond `400` and do not process the body.
 */
export class MuxWebhookSignatureError extends Error {
  /** Why verification failed. */
  readonly reason: MuxWebhookFailureReason

  /**
   * Builds the error.
   *
   * @param reason - Why verification failed.
   * @param message - Human-readable detail.
   */
  constructor(reason: MuxWebhookFailureReason, message: string) {
    super(message)
    this.name = 'MuxWebhookSignatureError'
    this.reason = reason
  }
}
