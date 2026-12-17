/**
 * Errors thrown by the OneSignal push notification provider.
 *
 * @module
 */

import type { OneSignalErrorBody } from './types.js'

/** The longest raw response text quoted in an error message. */
const MAX_DETAIL_LENGTH = 500

/**
 * A non-2xx response from the OneSignal API.
 *
 * `status` is the HTTP status, `code` is OneSignal's machine-readable error code when the
 * body carried one (most OneSignal errors are plain messages, so it is usually
 * `undefined`), and `body` is the parsed error body. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: OneSignal's status describes OUR request to OneSignal (a 403
 * is a wrong API key, a 400 a malformed notification), not the caller's request to the
 * app, so the API middleware must fall through to its generic 500 rather than echo it.
 */
export class OneSignalApiError extends Error {
  /** HTTP status of the OneSignal response. */
  readonly status: number
  /** OneSignal's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: OneSignalErrorBody | undefined
  /** Seconds to wait before retrying, from the `Retry-After` header (sent on every 429). */
  readonly retryAfter: number | undefined

  /**
   * Builds the error from a non-2xx OneSignal response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (used in the message when the body had no messages).
   * @param retryAfter - Seconds from the `Retry-After` header, if it was sent.
   */
  constructor(
    status: number,
    body: OneSignalErrorBody | undefined,
    rawBody: string,
    retryAfter?: number,
  ) {
    const detail =
      body && body.errors.length > 0
        ? body.errors.join('; ')
        : rawBody.trim().slice(0, MAX_DETAIL_LENGTH) || 'no response body'
    super(`OneSignal API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'OneSignalApiError'
    this.status = status
    this.code = body?.code
    this.body = body
    this.retryAfter = retryAfter
  }
}

/**
 * OneSignal accepted the request (HTTP 200) but sent the notification to nobody, because
 * no recipient is subscribed to push (unsubscribed, uninstalled, or unknown to the app).
 *
 * Carries `statusCode: 410`, the status `@molecule/api-push-notifications` uses for a dead
 * subscription, so the same `404`/`410` check that prunes Web Push and FCM rows prunes
 * these. It has no `errorKey`, so the API middleware never echoes the 410 to a client.
 */
export class OneSignalNotSubscribedError extends Error {
  /** Always `410`: the recipient is gone, delete its stored subscription. */
  readonly statusCode = 410
  /** The subscription IDs, external IDs or tokens that received nothing. */
  readonly recipients: string[]
  /** OneSignal's own reasons (for example `All included players are not subscribed`). */
  readonly reasons: string[]

  /**
   * Builds the error for recipients OneSignal did not send to.
   * @param recipients - The subscription IDs, external IDs or tokens that received nothing.
   * @param reasons - The reasons OneSignal returned, if any.
   */
  constructor(recipients: string[], reasons: string[] = []) {
    const reason = reasons.length > 0 ? reasons.join('; ') : 'not subscribed to push'
    const count = recipients.length === 1 ? '1 recipient' : `${recipients.length} recipients`
    super(`OneSignal sent nothing to ${count}: ${reason}`)
    this.name = 'OneSignalNotSubscribedError'
    this.recipients = recipients
    this.reasons = reasons
  }
}
