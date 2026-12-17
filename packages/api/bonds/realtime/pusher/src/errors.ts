/**
 * Errors thrown by the Pusher Channels realtime bond.
 *
 * @module
 */

/** The longest slice of a vendor response quoted in an error message. */
const MAX_DETAIL_LENGTH = 500

/**
 * Reads a machine-readable code out of an error response, when it has one.
 * Pusher itself answers errors with plain text; Pusher-compatible servers
 * (Soketi, Laravel Reverb) may answer JSON carrying a `code`.
 *
 * @param rawBody - The raw response text.
 * @returns The code as a string, or `undefined` when the body carries none.
 */
const readErrorCode = (rawBody: string): string | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch (_error) {
    // Intentional: a plain-text explanation (Pusher's normal error body) has no
    // code; the raw text is still reported through `body` and the message.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || !('code' in parsed)) return undefined
  const { code } = parsed
  return typeof code === 'string' || typeof code === 'number' ? String(code) : undefined
}

/**
 * A non-2xx response from the Pusher HTTP API.
 *
 * `status` is the HTTP status, `code` is the machine-readable code from a JSON
 * error body (Pusher's own errors are plain text, so it is usually
 * `undefined`), and `body` is the raw response text — Pusher's explanation.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: Pusher's status
 * describes OUR request to Pusher (a 401 is a bad key or secret, a 403 a
 * disabled app or an exhausted quota, a 413 an event over 10 KB), not the
 * caller's request to the app, so the API middleware must fall through to its
 * generic 500 rather than echo it.
 */
export class PusherApiError extends Error {
  /** HTTP status of the Pusher response. */
  readonly status: number
  /** Machine-readable error code from a JSON error body, when present. */
  readonly code: string | undefined
  /** The raw response text (Pusher explains errors in plain text). */
  readonly body: string

  /**
   * Builds the error from a non-2xx Pusher response.
   * @param status - HTTP status of the response.
   * @param rawBody - The raw response text.
   */
  constructor(status: number, rawBody: string) {
    const detail = rawBody.trim().slice(0, MAX_DETAIL_LENGTH) || 'no response body'
    super(`Pusher API error ${String(status)}: ${detail}`)
    this.name = 'PusherApiError'
    this.status = status
    this.code = readErrorCode(rawBody)
    this.body = rawBody
  }
}

/**
 * A channel subscription or user sign-in this bond refuses to sign: a join
 * guard said no, the channel is not one of this bond's, or the request is
 * malformed. Tagged `statusCode: 403` + `errorKey` because it describes the
 * CALLER's request — the API middleware answers 403, which is what a Pusher
 * client expects from a failed authorization.
 */
export class PusherAuthDeniedError extends Error {
  /** HTTP status the API should answer with. */
  readonly statusCode = 403
  /** Stable key the API error middleware reports. */
  readonly errorKey = 'realtime.joinDenied'
  /** Why the request was refused (safe to show the client). */
  readonly reason: string

  /**
   * Builds the denial.
   * @param reason - Why the request was refused.
   */
  constructor(reason: string) {
    super(`Pusher authorization denied: ${reason}`)
    this.name = 'PusherAuthDeniedError'
    this.reason = reason
  }
}

/**
 * A webhook request this bond does not accept. `statusCode` is `401` when the
 * signature or key does not match (or the webhook is too old) and `400` when a
 * correctly signed body is not a Pusher webhook payload. Tagged with
 * `errorKey` so the API middleware answers with that status.
 */
export class PusherWebhookError extends Error {
  /** HTTP status the API should answer with (`401` or `400`). */
  readonly statusCode: 400 | 401
  /** Stable key the API error middleware reports. */
  readonly errorKey = 'realtime.webhookRejected'

  /**
   * Builds the rejection.
   * @param statusCode - `401` for a failed verification, `400` for a malformed payload.
   * @param message - What was wrong with the request.
   * @param options - Standard error options (the `cause` of a parse failure).
   */
  constructor(statusCode: 400 | 401, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'PusherWebhookError'
    this.statusCode = statusCode
  }
}
