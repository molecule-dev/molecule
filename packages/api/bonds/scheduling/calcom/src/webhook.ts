/**
 * Cal.com webhook request validation.
 *
 * Cal.com signs each webhook request with
 * `hex(HMAC-SHA256(webhookSecret, rawBody))` in `X-Cal-Signature-256`
 * (`no-secret-provided` when the webhook has no secret). Uses ONLY
 * `node:crypto`: `createHmac` for the digest and `timingSafeEqual` for the
 * comparison.
 *
 * @see https://cal.com/help/webhooks
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The header Cal.com puts the signature in (lower-case, as Node exposes it). */
export const CALCOM_SIGNATURE_HEADER = 'x-cal-signature-256'

/** A hex HMAC-SHA256 digest: 32 bytes → 64 hex characters. */
const SIGNATURE_FORMAT = /^[0-9a-f]{64}$/i

/**
 * Verifies that a webhook request came from Cal.com.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when the
 * header is missing, repeated, malformed or `no-secret-provided`, or the
 * signature does not match. Throws only for a server-side mistake that would
 * otherwise reject every request: no secret is configured, or `rawBody` is
 * not a string or Buffer (a parsed body).
 *
 * Cal.com's signature carries no timestamp, so it cannot reject a replayed
 * request: make the handler idempotent (key it on the booking `uid` plus
 * `triggerEvent`).
 *
 * @param rawBody - The request body EXACTLY as received (string or Buffer). A
 *   parsed and re-serialized object has different bytes and fails every valid
 *   request — capture it with `express.raw({ type: 'application/json' })`.
 * @param signatureHeader - The `X-Cal-Signature-256` header value
 *   (`req.headers['x-cal-signature-256']`).
 * @param secret - The webhook's secret; defaults to `CALCOM_WEBHOOK_SECRET`, read on each call.
 * @returns `true` only when the signature is authentic.
 * @throws {Error} A tagged config-missing error when no secret is configured.
 * @throws {TypeError} When `rawBody` is not a string or Buffer.
 */
export const verifyWebhookSignature = (
  rawBody: string | Uint8Array,
  signatureHeader: string | string[] | undefined,
  secret?: string,
): boolean => {
  const key = secret || process.env.CALCOM_WEBHOOK_SECRET
  if (!key) {
    throw configNotConfiguredError('CALCOM_WEBHOOK_SECRET', 'Cal.com webhook verification')
  }
  const body = rawBody as unknown
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw new TypeError(
      'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
        "parsed object — capture it with express.raw({ type: 'application/json' })",
    )
  }

  // A repeated header (an array) is not a valid Cal.com request.
  if (typeof signatureHeader !== 'string' || !SIGNATURE_FORMAT.test(signatureHeader)) return false

  const expected = createHmac('sha256', key)
    .update(typeof body === 'string' ? Buffer.from(body, 'utf8') : body)
    .digest()
  return timingSafeEqual(expected, Buffer.from(signatureHeader, 'hex'))
}
