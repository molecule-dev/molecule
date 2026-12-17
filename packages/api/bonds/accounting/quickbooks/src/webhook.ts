/**
 * QuickBooks webhook signature verification.
 *
 * Intuit signs each webhook delivery with
 * `base64(HMAC-SHA256(verifierToken, rawBody))` in the `intuit-signature`
 * header. Uses ONLY `node:crypto`: `createHmac` for the digest and
 * `timingSafeEqual` for the comparison.
 *
 * @see https://developer.intuit.com/app/developer/qbo/docs/develop/webhooks
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The header Intuit puts the signature in (lower-case, as Node exposes it). */
export const QUICKBOOKS_SIGNATURE_HEADER = 'intuit-signature'

/** A base64 HMAC-SHA256 digest: 32 bytes → 43 characters plus one `=`. */
const SIGNATURE_FORMAT = /^[A-Za-z0-9+/]{43}=$/

/**
 * Reads a single header value; a repeated header (an array) is not a valid
 * delivery.
 * @param value - The raw header value.
 * @returns The value, or `undefined` when absent, empty or repeated.
 */
const single = (value: string | string[] | undefined): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/**
 * Verifies that a webhook delivery came from Intuit: the `intuit-signature`
 * header must be the base64 HMAC-SHA256 of the RAW body under your app's
 * webhook verifier token, compared in constant time.
 *
 * Answer `200` quickly for a valid delivery and do the work afterwards (a
 * notification only names what changed — read the record with
 * `getInvoice()` / `getContact()` for its current state); answer `401` for
 * an invalid one and do nothing with it.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when
 * the header is missing, repeated or malformed, or the signature does not
 * match. Throws only for a server-side mistake that would otherwise reject
 * every delivery: no verifier token is configured, or `rawBody` is a parsed
 * object instead of the raw string or Buffer.
 *
 * @param rawBody - The request body EXACTLY as received (string or Buffer).
 *   A parsed and re-serialized object has different bytes and fails every
 *   valid delivery — capture it with `express.raw({ type: 'application/json' })`.
 * @param signatureHeader - The `intuit-signature` header value (`req.headers['intuit-signature']`).
 * @param verifierToken - The webhook verifier token; defaults to
 *   `QUICKBOOKS_VERIFIER_TOKEN`, read on each call.
 * @returns `true` only when the signature is authentic.
 * @throws {Error} A tagged config-missing error when no verifier token is configured.
 * @throws {TypeError} When `rawBody` is not a string or Buffer.
 */
export const verifyWebhookSignature = (
  rawBody: string | Uint8Array,
  signatureHeader: string | string[] | undefined,
  verifierToken?: string,
): boolean => {
  const key = verifierToken || process.env.QUICKBOOKS_VERIFIER_TOKEN
  if (!key) {
    throw configNotConfiguredError('QUICKBOOKS_VERIFIER_TOKEN', 'QuickBooks webhook verification')
  }
  const body = rawBody as unknown
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw new TypeError(
      'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
        "parsed object — capture it with express.raw({ type: 'application/json' })",
    )
  }

  const signature = single(signatureHeader)
  if (!signature || !SIGNATURE_FORMAT.test(signature)) return false

  const expected = createHmac('sha256', key)
    .update(typeof body === 'string' ? Buffer.from(body, 'utf8') : body)
    .digest()
  return timingSafeEqual(expected, Buffer.from(signature, 'base64'))
}
