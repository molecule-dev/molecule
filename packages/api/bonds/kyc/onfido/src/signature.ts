/**
 * Onfido webhook signature verification.
 *
 * Onfido signs every webhook with HMAC-SHA256 over the exact raw request
 * body, keyed by the webhook's token, and sends the hex digest in the
 * `X-SHA2-Signature` header. There is no timestamp in the signature, so
 * process events idempotently (the same event may be delivered more than once).
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

import { OnfidoWebhookError } from './errors.js'

/** The (lower-cased) header Onfido puts the HMAC-SHA256 hex digest in. */
export const ONFIDO_SIGNATURE_HEADER = 'x-sha2-signature'

/**
 * Verifies an Onfido webhook signature in constant time.
 *
 * @param payload - The raw request body exactly as received (string or Buffer) — never a re-serialized JSON object.
 * @param signature - The `X-SHA2-Signature` header value.
 * @param webhookToken - The webhook's token from the Onfido dashboard.
 * @throws {OnfidoWebhookError} With reason `signature_missing`, `signature_malformed` or `signature_mismatch`.
 */
export const verifyOnfidoSignature = (
  payload: string | Buffer,
  signature: string | undefined,
  webhookToken: string,
): void => {
  const candidate = signature?.trim()
  if (!candidate) {
    throw new OnfidoWebhookError('signature_missing', 'Onfido webhook signature missing')
  }
  if (!/^[0-9a-f]{64}$/i.test(candidate)) {
    throw new OnfidoWebhookError('signature_malformed', 'Onfido webhook signature malformed')
  }
  const hmac = createHmac('sha256', webhookToken)
  if (typeof payload === 'string') hmac.update(payload, 'utf8')
  else hmac.update(payload)
  const expected = hmac.digest()
  if (!timingSafeEqual(Buffer.from(candidate, 'hex'), expected)) {
    throw new OnfidoWebhookError('signature_mismatch', 'Onfido webhook signature mismatch')
  }
}
