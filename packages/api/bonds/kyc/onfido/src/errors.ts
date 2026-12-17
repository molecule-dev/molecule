/**
 * Errors thrown by the Onfido KYC bond.
 *
 * None of them carries `statusCode` / `errorKey`: an Onfido status describes
 * OUR request to Onfido (a 401 is a bad API token, a 404 an unknown workflow
 * run), not the caller's request to the app, so API middleware answers with
 * its generic 500 instead of echoing Onfido's status. Messages never include
 * the API token, the webhook token, or Onfido's free-text error details
 * (validation messages can echo applicant data); the parsed body stays on
 * {@link OnfidoApiError.body} for debugging.
 *
 * @module
 */

import type { KycStatus } from '@molecule/api-kyc'

import type { OnfidoErrorBody } from './types.js'

/**
 * A non-2xx response from the Onfido API.
 *
 * `status` is the HTTP status, `code` is Onfido's error `type` (e.g.
 * `validation_error`, `authorization_error`, `resource_not_found`) when the
 * body carried one, and `body` is the parsed error body.
 */
export class OnfidoApiError extends Error {
  /** HTTP status of the Onfido response. */
  readonly status: number
  /** Onfido's error type from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: OnfidoErrorBody | undefined
  /** The bond operation that failed (e.g. `createApplicant`). */
  readonly operation: string

  /**
   * Builds the error from a non-2xx Onfido response.
   *
   * @param operation - The bond operation that made the request.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was JSON.
   */
  constructor(operation: string, status: number, body: OnfidoErrorBody | undefined) {
    super(`Onfido ${operation} failed: HTTP ${status}${body?.type ? ` (${body.type})` : ''}`)
    this.name = 'OnfidoApiError'
    this.status = status
    this.code = body?.type
    this.body = body
    this.operation = operation
  }
}

/**
 * Why an Onfido request produced no usable response.
 *
 * - `timeout` — no response within the configured `timeoutMs`.
 * - `network` — the request never completed (DNS, TLS, refused connection, a redirect).
 * - `invalid_response` — a 2xx answer that is not the JSON object the bond expects.
 */
export type OnfidoRequestFailure = 'timeout' | 'network' | 'invalid_response'

/**
 * An Onfido request that failed before an HTTP status could be read, or
 * whose successful response could not be used. The underlying error (if
 * any) is kept as `cause`.
 */
export class OnfidoRequestError extends Error {
  /** The failure class. */
  readonly code: OnfidoRequestFailure
  /** The bond operation that failed (e.g. `getStatus`). */
  readonly operation: string

  /**
   * Builds the error.
   *
   * @param operation - The bond operation that made the request.
   * @param code - The failure class.
   * @param cause - The underlying error, when there was one.
   */
  constructor(operation: string, code: OnfidoRequestFailure, cause?: unknown) {
    super(`Onfido ${operation} failed: ${code}`, cause === undefined ? undefined : { cause })
    this.name = 'OnfidoRequestError'
    this.code = code
    this.operation = operation
  }
}

/**
 * Why `processWebhook` refused an inbound webhook.
 *
 * - `signature_missing` / `signature_malformed` / `signature_mismatch` — the
 *   request is not provably from Onfido: answer 4xx and change nothing.
 * - `invalid_payload` — signed, but not an Onfido webhook payload.
 * - `unsupported_event` — signed and valid, but an event that carries no
 *   decision (e.g. `check.started`, or a workflow run that ended in `review`):
 *   answer 2xx so Onfido stops retrying, and unsubscribe the webhook from
 *   events you do not need.
 */
export type OnfidoWebhookFailure =
  | 'signature_missing'
  | 'signature_malformed'
  | 'signature_mismatch'
  | 'invalid_payload'
  | 'unsupported_event'

/** An inbound Onfido webhook that was refused. Check `reason` before choosing 2xx or 4xx. */
export class OnfidoWebhookError extends Error {
  /** Why the webhook was refused. */
  readonly reason: OnfidoWebhookFailure

  /**
   * Builds the error.
   *
   * @param reason - Why the webhook was refused.
   * @param message - Human-readable description (never includes the token).
   * @param cause - The underlying error, when there was one.
   */
  constructor(reason: OnfidoWebhookFailure, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'OnfidoWebhookError'
    this.reason = reason
  }
}

/**
 * Thrown by `cancelVerificationSession` for a session that is still open or
 * already decided: Onfido's API has no endpoint to cancel a workflow run or
 * a check. An open session ends on its own when the user abandons it or its
 * link expires; `currentStatus` is its status when the cancel was refused.
 */
export class OnfidoCancelUnsupportedError extends Error {
  /** The session's normalized status when the cancel was refused. */
  readonly currentStatus: KycStatus

  /**
   * Builds the error.
   *
   * @param sessionId - The molecule session id that could not be canceled.
   * @param currentStatus - The session's normalized status.
   */
  constructor(sessionId: string, currentStatus: KycStatus) {
    super(
      `Onfido cannot cancel session ${sessionId} (status: ${currentStatus}): its API has no cancel endpoint for workflow runs or checks`,
    )
    this.name = 'OnfidoCancelUnsupportedError'
    this.currentStatus = currentStatus
  }
}
