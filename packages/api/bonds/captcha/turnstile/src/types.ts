/**
 * Wire types for Cloudflare Turnstile's siteverify endpoint.
 *
 * @module
 */

/**
 * The caller-supplied form fields of `POST /siteverify`. The `secret` field is
 * added from `TURNSTILE_SECRET_KEY` by the client and never passed around.
 */
export interface TurnstileSiteverifyRequest {
  /** The response token the widget produced in the browser. */
  response: string
  /** The end user's IP address. */
  remoteip?: string
  /** A UUID that lets the same token be verified again by a retry. */
  idempotency_key?: string
}

/**
 * A siteverify verdict, narrowed from the JSON body Turnstile returns.
 */
export interface TurnstileSiteverifyResponse {
  /** Whether Turnstile accepted the token. */
  success: boolean
  /** Turnstile's failure codes (`error-codes` on the wire); empty on success. */
  errorCodes: string[]
  /** When the challenge was solved (ISO 8601), on success. */
  challengeTs?: string
  /** The hostname the widget was solved on, on success. */
  hostname?: string
  /** The action the widget was rendered with, when it had one. */
  action?: string
  /** The customer data the widget was rendered with, when it had any. */
  cdata?: string
}
