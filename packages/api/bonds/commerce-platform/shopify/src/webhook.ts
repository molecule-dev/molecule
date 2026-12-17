/**
 * Shopify webhook delivery verification.
 *
 * Shopify signs every HTTPS webhook delivery with
 * `base64(HMAC-SHA256(secret, rawBody))` in `X-Shopify-Hmac-Sha256`. Uses
 * ONLY `node:crypto`: `createHmac` for the digest and `timingSafeEqual` for
 * the comparison.
 *
 * @see https://shopify.dev/docs/apps/build/webhooks/verify-deliveries
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The header Shopify puts the signature in (lower-case, as Node exposes it). */
export const SHOPIFY_HMAC_HEADER = 'x-shopify-hmac-sha256'

/**
 * The header carrying the delivery's id. Retries of one delivery keep the
 * same id — record it to ignore duplicates.
 */
export const SHOPIFY_WEBHOOK_ID_HEADER = 'x-shopify-webhook-id'

/** A base64 HMAC-SHA256 digest: 32 bytes → 43 characters plus one `=`. */
const SIGNATURE_FORMAT = /^[A-Za-z0-9+/]{43}=$/

/**
 * Verifies that a webhook delivery came from Shopify.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when
 * the header is missing, repeated or malformed, or the signature does not
 * match. Throws only for a server-side mistake that would otherwise reject
 * every delivery: no secret is configured, or `rawBody` is a parsed object
 * instead of the raw bytes.
 *
 * Shopify signs no timestamp, so a valid delivery can be replayed: record
 * the `X-Shopify-Webhook-Id` of each processed delivery and skip repeats.
 *
 * @example
 * ```typescript
 * // app.post('/webhooks/shopify', express.raw({ type: 'application/json' }), (req, res) => {
 * //   if (!verifyWebhookSignature(req.body, req.headers['x-shopify-hmac-sha256'])) {
 * //     return res.status(401).end()
 * //   }
 * //   const payload = JSON.parse(req.body.toString('utf8'))
 * //   …
 * ```
 *
 * @param rawBody - The request body EXACTLY as received (string or Buffer).
 *   A parsed and re-serialized object has different bytes and fails every
 *   valid delivery — capture the raw body (`express.raw({ type:
 *   'application/json' })`).
 * @param hmacHeader - The `X-Shopify-Hmac-Sha256` header value
 *   (`req.headers['x-shopify-hmac-sha256']`).
 * @param secret - The signing secret; defaults to `SHOPIFY_WEBHOOK_SECRET`,
 *   then `SHOPIFY_CLIENT_SECRET`, read on each call.
 * @returns `true` only when the signature is authentic.
 * @throws {Error} A tagged config-missing error when no secret is configured.
 * @throws {TypeError} When `rawBody` is not a string or Buffer.
 */
export const verifyWebhookSignature = (
  rawBody: string | Uint8Array,
  hmacHeader: string | string[] | null | undefined,
  secret?: string,
): boolean => {
  const key =
    secret ||
    process.env.SHOPIFY_WEBHOOK_SECRET?.trim() ||
    process.env.SHOPIFY_CLIENT_SECRET?.trim()
  if (!key) {
    throw configNotConfiguredError('SHOPIFY_WEBHOOK_SECRET', 'Shopify webhook verification')
  }
  const body = rawBody as unknown
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw new TypeError(
      'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
        "parsed object — capture it with express.raw({ type: 'application/json' })",
    )
  }

  const signature = typeof hmacHeader === 'string' ? hmacHeader.trim() : undefined
  if (!signature || !SIGNATURE_FORMAT.test(signature)) return false

  const expected = createHmac('sha256', key)
    .update(typeof body === 'string' ? Buffer.from(body, 'utf8') : body)
    .digest()
  return timingSafeEqual(expected, Buffer.from(signature, 'base64'))
}
