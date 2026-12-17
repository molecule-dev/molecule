/**
 * Errors thrown by the Novu notifications provider.
 *
 * @module
 */

import type { NovuErrorBody, NovuTriggerStatus } from './types.js'

/** The longest raw response text quoted in an error message. */
const MAX_DETAIL_LENGTH = 500

/**
 * A non-2xx response from the Novu API.
 *
 * `status` is the HTTP status, `code` is Novu's short error label (such as
 * `Bad Request` or `Unprocessable Entity`) when the body carried one, and
 * `body` is the parsed error body. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: Novu's status describes OUR request to Novu (a
 * 401 is a wrong API key, a 422 an unknown workflow), not the caller's
 * request to the app, so the API middleware must fall through to its
 * generic 500 rather than echo it.
 */
export class NovuApiError extends Error {
  /** HTTP status of the Novu response. */
  readonly status: number
  /** Novu's short error label from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: NovuErrorBody | undefined
  /** Seconds to wait before retrying, from the `Retry-After` header (sent with a 429). */
  readonly retryAfter: number | undefined

  /**
   * Builds the error from a non-2xx Novu response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (used in the message when the body had no messages).
   * @param retryAfter - Seconds from the `Retry-After` header, if it was sent.
   */
  constructor(
    status: number,
    body: NovuErrorBody | undefined,
    rawBody: string,
    retryAfter?: number,
  ) {
    const detail =
      body && body.messages.length > 0
        ? body.messages.join('; ')
        : rawBody.trim().slice(0, MAX_DETAIL_LENGTH) || 'no response body'
    super(`Novu API error ${status}${body?.error ? ` (${body.error})` : ''}: ${detail}`)
    this.name = 'NovuApiError'
    this.status = status
    this.code = body?.error
    this.body = body
    this.retryAfter = retryAfter
  }
}

/**
 * Novu accepted a trigger (HTTP 2xx) but did not process it, so nothing will
 * be delivered — the workflow is inactive or has no steps, the recipient or
 * tenant is missing, or the recipients were invalid.
 */
export class NovuTriggerError extends Error {
  /** Novu's processing status, such as `trigger_not_active`. */
  readonly triggerStatus: NovuTriggerStatus
  /** The transaction ID of the trigger, when Novu returned one. */
  readonly transactionId: string | undefined
  /** Error messages Novu attached to the trigger. */
  readonly errors: string[]

  /**
   * Builds the error from an unprocessed trigger result.
   * @param workflowId - The workflow that was triggered.
   * @param triggerStatus - Novu's processing status.
   * @param transactionId - The trigger's transaction ID, if any.
   * @param errors - Error messages Novu attached, if any.
   */
  constructor(
    workflowId: string,
    triggerStatus: NovuTriggerStatus,
    transactionId: string | undefined,
    errors: string[],
  ) {
    super(
      `Novu did not process workflow "${workflowId}" (status: ${triggerStatus})` +
        (errors.length > 0 ? `: ${errors.join('; ')}` : '') +
        (triggerStatus === 'trigger_not_active'
          ? ' — activate the workflow in the Novu dashboard for this environment.'
          : ''),
    )
    this.name = 'NovuTriggerError'
    this.triggerStatus = triggerStatus
    this.transactionId = transactionId
    this.errors = errors
  }
}

/**
 * Novu answered with HTTP 2xx but the body did not have the shape this
 * operation needs (for example no subscriber where one was expected), so
 * the provider refuses to guess a result.
 */
export class NovuResponseError extends Error {
  /** HTTP status of the Novu response. */
  readonly status: number

  /**
   * Builds the error for an unexpected 2xx body.
   * @param operation - The provider operation whose response was malformed.
   * @param status - HTTP status of the response.
   * @param expected - What the operation expected, such as `a subscriber`.
   */
  constructor(operation: string, status: number, expected: string) {
    super(`Novu ${operation} returned HTTP ${status} without ${expected}`)
    this.name = 'NovuResponseError'
    this.status = status
  }
}

/**
 * A Novu request did not answer within the configured timeout.
 */
export class NovuTimeoutError extends Error {
  /** The timeout that elapsed, in milliseconds. */
  readonly timeoutMs: number

  /**
   * Builds the error for a request that timed out.
   * @param operation - The provider operation that timed out.
   * @param timeoutMs - The timeout that elapsed, in milliseconds.
   */
  constructor(operation: string, timeoutMs: number) {
    super(`Novu ${operation} request timed out after ${timeoutMs} ms`)
    this.name = 'NovuTimeoutError'
    this.timeoutMs = timeoutMs
  }
}
