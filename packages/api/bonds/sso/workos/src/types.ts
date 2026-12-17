/**
 * Types for WorkOS webhook signature verification.
 *
 * @module
 */

/**
 * Parameters for {@link verifyWebhookSignature}.
 */
export interface VerifyWebhookSignatureParams {
  /**
   * The request body EXACTLY as received — a string or a `Buffer`. A parsed
   * object re-serialized with `JSON.stringify` changes the bytes and fails
   * every valid webhook: in Express mount `express.raw({ type:
   * 'application/json' })` on the webhook route (before any `express.json()`).
   */
  rawBody: string | Uint8Array
  /**
   * The `WorkOS-Signature` header value (`t=<ms>, v1=<hex>`). Pass
   * `req.headers['workos-signature']` directly: a missing header (`undefined`
   * / `null`) or a repeated one (an array) verifies as `false`.
   */
  signatureHeader: string | string[] | null | undefined
  /**
   * The webhook endpoint's signing secret. Defaults to
   * `WORKOS_WEBHOOK_SECRET`, read on each call.
   */
  secret?: string
  /**
   * The largest accepted difference between the signature's timestamp and
   * now, in MILLISECONDS. Defaults to {@link WORKOS_WEBHOOK_TOLERANCE_MS}
   * (180 000 — three minutes, the WorkOS SDKs' default).
   */
  toleranceMs?: number
  /** The current time in milliseconds since the epoch; injectable for tests. */
  now?: number
}

/**
 * The parts of a `WorkOS-Signature` header.
 */
export interface ParsedWorkOSSignature {
  /** The `t` value exactly as sent — the string that was signed. */
  timestamp: string
  /** `t` as a number: when WorkOS issued the event, in milliseconds since the epoch. */
  issuedAt: number
  /** Every `v1` value (hex HMAC-SHA256 digests) in the header. */
  signatures: string[]
}

/**
 * Parameters for {@link createWebhookSignatureHeader}.
 */
export interface CreateWebhookSignatureHeaderParams {
  /** The exact body the test request will send. */
  rawBody: string | Uint8Array
  /** The signing secret. Defaults to `WORKOS_WEBHOOK_SECRET`, read on each call. */
  secret?: string
  /** The signing time in milliseconds since the epoch. Defaults to `Date.now()`. */
  timestamp?: number
}
