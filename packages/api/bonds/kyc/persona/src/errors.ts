/**
 * Errors thrown by the Persona KYC bond.
 *
 * None of them carries `statusCode` / `errorKey`: a Persona status describes
 * OUR request to Persona (a 401 is a bad API key, a 404 an unknown inquiry),
 * not the caller's request to the app, so API middleware must answer with its
 * generic 500 instead of echoing Persona's status. Messages never include the
 * API key, the webhook secret, or Persona's free-text error details.
 *
 * @module
 */

import type { PersonaErrorBody } from './types.js'

/**
 * A non-2xx response from the Persona API.
 *
 * `status` is the HTTP status, `code` is the first error `title` Persona
 * returned (its JSON:API errors carry no separate machine code), and `body` is
 * the parsed error body when the response was JSON.
 */
export class PersonaApiError extends Error {
  /** HTTP status of the Persona response. */
  readonly status: number
  /** The first error title from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: PersonaErrorBody | undefined
  /** The bond operation that failed (e.g. `createSession`). */
  readonly operation: string

  /**
   * Builds the error from a non-2xx Persona response.
   *
   * @param operation - The bond operation that made the request.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was JSON.
   */
  constructor(operation: string, status: number, body: PersonaErrorBody | undefined) {
    const code = body?.errors.find((item) => item.title)?.title
    super(`Persona ${operation} failed: HTTP ${status}${code ? ` (${code})` : ''}`)
    this.name = 'PersonaApiError'
    this.status = status
    this.code = code
    this.body = body
    this.operation = operation
  }
}

/**
 * Why a Persona request produced no usable response.
 *
 * - `timeout` — no response within the configured `timeoutMs`.
 * - `network` — the request never completed (DNS, TLS, refused connection, a redirect).
 * - `invalid_response` — a 2xx answer that is not the JSON object the bond expects.
 */
export type PersonaRequestFailure = 'timeout' | 'network' | 'invalid_response'

/**
 * A Persona request that failed before an HTTP error status could be read,
 * or whose successful response could not be used. The underlying error (if
 * any) is kept as `cause`.
 */
export class PersonaRequestError extends Error {
  /** The failure class. */
  readonly code: PersonaRequestFailure
  /** The bond operation that failed (e.g. `getStatus`). */
  readonly operation: string

  /**
   * Builds the error.
   *
   * @param operation - The bond operation that made the request.
   * @param code - The failure class.
   * @param cause - The underlying error, when there was one.
   */
  constructor(operation: string, code: PersonaRequestFailure, cause?: unknown) {
    super(`Persona ${operation} failed: ${code}`, cause === undefined ? undefined : { cause })
    this.name = 'PersonaRequestError'
    this.code = code
    this.operation = operation
  }
}

/**
 * Why {@link verifyPersonaSignature} or `processWebhook` refused an inbound
 * webhook.
 *
 * - `signature_missing` / `signature_malformed` / `signature_expired` /
 *   `signature_mismatch` — the request is not provably from Persona: answer 4xx.
 * - `invalid_payload` — signed, but not a Persona inquiry event.
 * - `unsupported_event` — signed and valid, but an event this bond does not
 *   normalize (e.g. `inquiry.started`); unsubscribe the webhook from it.
 */
export type PersonaWebhookFailure =
  | 'signature_missing'
  | 'signature_malformed'
  | 'signature_expired'
  | 'signature_mismatch'
  | 'invalid_payload'
  | 'unsupported_event'

/** An inbound Persona webhook that was refused. */
export class PersonaWebhookError extends Error {
  /** Why the webhook was refused. */
  readonly reason: PersonaWebhookFailure

  /**
   * Builds the error.
   *
   * @param reason - Why the webhook was refused.
   * @param message - Human-readable description (never includes the secret).
   * @param cause - The underlying error, when there was one.
   */
  constructor(reason: PersonaWebhookFailure, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'PersonaWebhookError'
    this.reason = reason
  }
}
